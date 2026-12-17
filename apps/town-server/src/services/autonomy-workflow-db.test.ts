import { existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createDbPool, runMigrations, SystemConfigStore } from '@ai-town/kernel-core';
import { seedMunicipalTown } from '@ai-town/municipal-zones';
import type { PlanGraph } from '@ai-town/workflow';
import dotenv from 'dotenv';
import type { Pool } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ApprovalNotifier } from './approval-notifier.js';
import {
  cancelAsyncJob,
  createWait,
  recheckHandover,
  recheckWait,
  recordHandoverReceipt,
  redeliverHandover,
  refreshAsyncJob,
} from './autonomy-coordination-service.js';
import {
  consumeReviewEvidence,
  correctInputSnapshot,
  createOrGetConflict,
  freezeInputSnapshot,
  issueReviewEvidence,
  previewResourceConflict,
  previewSnapshotCorrection,
  resolveResourceConflict,
} from './autonomy-evidence-service.js';
import {
  cancelCampaignMerge,
  mergeCampaigns,
  previewCampaignMerge,
} from './campaign-actions-service.js';
import { createCampaign, publishPlan } from './campaign-service.js';
import { DepotNotifier } from './depot-notifier.js';
import {
  ensureBusinessIntent,
  reconcileDelivery,
  recordDeliveryAttempt,
  repeatIntent,
  retryDelivery,
} from './delivery-intent-service.js';
import { cancelRun, listRunOutcomes, pauseRun, resumeRun } from './workflow-run-controls.js';
import { startRun, syncRun, type DispatchPort } from './workflow-runner.js';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../..');
const localTestEnv = path.join(REPO_ROOT, '.env.test.local');
dotenv.config({ path: existsSync(localTestEnv) ? localTestEnv : path.join(REPO_ROOT, '.env') });

const url = process.env['TEST_DATABASE_URL'];
const MIGRATIONS_DIR = path.join(REPO_ROOT, 'packages', 'kernel-core', 'migrations');
const SCHEMA = 'v72_wave1_autonomy_test';
const noopDispatch: DispatchPort = { async enqueueTaskDispatch() {} };

describe.runIf(Boolean(url))('Wave 1 autonomy core & workflow special nodes', () => {
  let admin!: Pool;
  let pool!: Pool;

  beforeAll(async () => {
    admin = createDbPool(url!, { max: 2 });
    await admin.query(`DROP SCHEMA IF EXISTS ${SCHEMA} CASCADE`);
    await admin.query(`CREATE SCHEMA ${SCHEMA}`);
    pool = createDbPool(url!, { max: 10, options: `-c search_path=${SCHEMA},public` });
    await runMigrations(pool, MIGRATIONS_DIR);
    await seedMunicipalTown(pool, new SystemConfigStore(pool));
  }, 120_000);

  afterAll(async () => {
    await pool?.end();
    await admin?.query(`DROP SCHEMA IF EXISTS ${SCHEMA} CASCADE`);
    await admin?.end();
  });

  it('executes WAIT, APPROVAL, VERIFY, NOTIFY and SUBFLOW nodes to completion', async () => {
    const plan: PlanGraph = {
      version: 1,
      entry: 'wait_step',
      nodes: [
        { id: 'wait_step', kind: 'WAIT', timeout: 'PT30M' },
        { id: 'approve_step', kind: 'APPROVAL', approverRule: 'OWNER', timeout: 'PT1H', accept: 'approve run' },
        {
          id: 'sub_step',
          kind: 'SUBFLOW',
          plan: {
            version: 1,
            entry: 's_notify',
            nodes: [
              { id: 's_notify', kind: 'NOTIFY', template: 'subflow ping' },
              { id: 's_end', kind: 'END', result: 'SUCCESS' },
            ],
            edges: [['s_notify', 'ok', 's_end']],
          },
        },
        { id: 'verify_step', kind: 'VERIFY', accept: 'checked sub_step output' },
        { id: 'notify_step', kind: 'NOTIFY', template: 'all done' },
        { id: 'done', kind: 'END', result: 'SUCCESS' },
        { id: 'failed', kind: 'END', result: 'FAILURE' },
      ],
      edges: [
        ['wait_step', 'ok', 'approve_step'],
        ['wait_step', 'timeout', 'failed'],
        ['approve_step', 'ok', 'sub_step'],
        ['approve_step', 'error', 'failed'],
        ['sub_step', 'ok', 'verify_step'],
        ['sub_step', 'error', 'failed'],
        ['verify_step', 'ok', 'notify_step'],
        ['verify_step', 'error', 'failed'],
        ['notify_step', 'ok', 'done'],
        ['notify_step', 'error', 'failed'],
      ],
    };

    const goal = await createCampaign(pool, {
      title: 'special-nodes',
      userRawGoal: 'test all special node executors',
      ownerAgentId: 'mayor',
    });
    await publishPlan(pool, goal.campaign_id, plan, 'mayor');

    const started = await startRun({ pool, dispatch: noopDispatch }, { campaignId: goal.campaign_id, triggerSource: 'MANUAL' });
    expect(started.status).toBe('RUNNING');

    // Satisfy WAIT via due_actions
    const waitRes = await pool.query<{ wait_id: string }>(
      `SELECT wait_id FROM due_actions WHERE resume_key = $1`,
      [`wf-wait:${started.runId}:wait_step`],
    );
    expect(waitRes.rows).toHaveLength(1);
    await recheckWait(pool, waitRes.rows[0]!.wait_id, { satisfied: true, successorRef: 'approve_step' });

    const mid = await syncRun({ pool, dispatch: noopDispatch }, started.runId);
    expect(mid?.run['status']).toBe('RUNNING');

    // Approve APPROVAL via decision_items
    const decRes = await pool.query<{ decision_id: string }>(
      `SELECT decision_id FROM decision_items WHERE source_key = $1`,
      [`wf-approval:${started.runId}:approve_step`],
    );
    expect(decRes.rows).toHaveLength(1);
    await pool.query(`UPDATE decision_items SET status = 'CLOSED', updated_at = NOW() WHERE decision_id = $1`, [
      decRes.rows[0]!.decision_id,
    ]);

    const fin = await syncRun({ pool, dispatch: noopDispatch }, started.runId);
    expect(fin?.run['status']).toBe('SUCCEEDED');

    const outcomes = await listRunOutcomes(pool, started.runId);
    expect(outcomes.intents.length).toBeGreaterThanOrEqual(1);
  });

  it('persists ApprovalNotifier & DepotNotifier across restarts and filters failed tasks (F06)', async () => {
    const tFail = await pool.query<{ task_id: string }>(
      `INSERT INTO tasks (title, target_zone_id, assigned_agent_id, status, objective_spec)
       VALUES ('failed-depot-task', 'zone.depot', 'mayor', 'FAILED_ESCALATED', '{}'::jsonb) RETURNING task_id`,
    );
    const tOk = await pool.query<{ task_id: string }>(
      `INSERT INTO tasks (title, target_zone_id, assigned_agent_id, status, objective_spec)
       VALUES ('ok-depot-task', 'zone.depot', 'mayor', 'COMPLETED', '{}'::jsonb) RETURNING task_id`,
    );
    const hFail = 'a'.repeat(64);
    const hOk = 'b'.repeat(64);
    await pool.query(
      `INSERT INTO depot_artifacts (artifact_uri, sha256_hash, producer_zone_id, producer_task_id, file_name, mime_type, byte_size, storage_rel_path)
       VALUES
         ($1, $2, 'zone.depot', $3, 'bad.txt', 'text/plain', 10, 'bad.txt'),
         ($4, $5, 'zone.depot', $6, 'good.txt', 'text/plain', 12, 'good.txt')`,
      [`depot://sha256:${hFail}/bad.txt`, hFail, tFail.rows[0]!.task_id, `depot://sha256:${hOk}/good.txt`, hOk, tOk.rows[0]!.task_id],
    );

    const sentTitles: string[] = [];
    const stubIm = {
      send: async (m: { title: string }) => {
        sentTitles.push(m.title);
        return { delivered: 1, suppressed: 0, failed: 0 };
      },
      sendApprovalCard: async () => ({ delivered: 1, suppressed: 0, failed: 0 }),
    };
    const stubWs = { publishAlert: () => {} };
    const scrubber = { scrub: (s: string) => s };

    const d1 = new DepotNotifier({ pool, imNotifier: stubIm as never, wsHub: stubWs as never, scrubber });
    expect(await d1.pollOnce()).toBe(1);
    expect(sentTitles).toEqual(['驿站新成品 · good.txt']);

    // Simulated restart: fresh DepotNotifier instance must NOT re-send delivered artifact
    const d2 = new DepotNotifier({ pool, imNotifier: stubIm as never, wsHub: stubWs as never, scrubber });
    expect(await d2.pollOnce()).toBe(0);

    // Same for ApprovalNotifier
    await pool.query(
      `INSERT INTO approval_requests (task_id, agent_id, zone_id, risk_category, action_summary, frozen_call_args, status)
       VALUES ($1, 'mayor', 'zone.citadel', 'DELETE_OP', 'approval persist test', '{}'::jsonb, 'PENDING')`,
      [tOk.rows[0]!.task_id],
    );
    const a1 = new ApprovalNotifier({ pool, imNotifier: stubIm as never, wsHub: stubWs as never, scrubber });
    expect(await a1.pollOnce()).toBe(1);
    const a2 = new ApprovalNotifier({ pool, imNotifier: stubIm as never, wsHub: stubWs as never, scrubber });
    expect(await a2.pollOnce()).toBe(0);
  });

  it('guards UNKNOWN delivery retry, repeats confirmed intent, and checks snapshot cutoff (T54, T77, T78, T79)', async () => {
    const { intent } = await ensureBusinessIntent(pool, {
      businessKey: 'intent:t54',
      purposeRef: 'daily.report',
      objectRef: 'report:2026-12-15',
      effectKind: 'NOTIFY',
      args: { count: 1 },
    });
    const outbox = await recordDeliveryAttempt(pool, {
      messageKey: 'msg:t54',
      channelRef: 'telegram',
      payloadRef: 'report:1',
      payloadJson: { ok: true },
      intentId: intent.intent_id,
      state: 'UNKNOWN',
    });

    await expect(retryDelivery(pool, outbox.delivery_id, {})).rejects.toMatchObject({
      code: 'DELIVERY_UNKNOWN_UNRECONCILED',
    });
    const reconciled = await reconcileDelivery(pool, outbox.delivery_id, {
      outcome: 'DELIVERED',
      proofRef: 'tg-msg-42',
    });
    expect(reconciled.state).toBe('DELIVERED');
    const repeated = await repeatIntent(pool, intent.intent_id, {
      reason: 'owner requested resend',
      confirmationRef: 'confirm-1',
    });
    expect(repeated.previousId).toBe(intent.intent_id);

    // T77 cutoff freeze + anti-backflow + append-only correction
    const snap = await freezeInputSnapshot(pool, {
      nodeKey: 'ingest',
      windowStart: new Date('2026-12-15T00:00:00Z'),
      windowEnd: new Date('2026-12-15T12:00:00Z'),
      candidates: [
        { sourceKey: 'a', confirmedAt: '2026-12-15T11:59:58Z', completed: true },
        { sourceKey: 'b', confirmedAt: '2026-12-15T12:00:00Z', completed: true },
        { sourceKey: 'c', confirmedAt: '2026-12-15T11:50:00Z', completed: false },
        { sourceKey: 'd', confirmedAt: '2026-12-15T11:55:00Z', isRunOutput: true },
      ],
    });
    expect(snap.counts['included']).toBe(1);
    expect(snap.counts['excludedLate']).toBe(1);
    expect(snap.counts['excludedIncomplete']).toBe(1);
    expect(snap.counts['excludedBackflow']).toBe(1);

    const corrPreview = await previewSnapshotCorrection(pool, snap.snapshot_id, [
      { sourceKey: 'a', confirmedAt: '2026-12-15T11:59:58Z', completed: true },
      { sourceKey: 'a2', confirmedAt: '2026-12-15T11:59:59Z', completed: true },
    ]);
    const snap2 = await correctInputSnapshot(pool, snap.snapshot_id, {
      candidates: [
        { sourceKey: 'a', confirmedAt: '2026-12-15T11:59:58Z', completed: true },
        { sourceKey: 'a2', confirmedAt: '2026-12-15T11:59:59Z', completed: true },
      ],
      reason: 'include a2',
      previewDigest: corrPreview.previewDigest,
    });
    expect(snap2.previous_id).toBe(snap.snapshot_id);

    // T78 resource_conflicts stale fact_rev protection
    const conflict = await createOrGetConflict(pool, {
      resourceKey: 'schedule:s1',
      scopeKey: 'enabled',
      factRev: 'rev-1',
      contenders: [{ action: 'enable' }, { action: 'disable' }],
    });
    await previewResourceConflict(pool, conflict.conflict_id);
    await expect(
      resolveResourceConflict(pool, conflict.conflict_id, {
        selectedAction: { enabled: true },
        currentFactRev: 'rev-2-manual-edit',
      }),
    ).rejects.toMatchObject({ code: 'CONFLICT_FACT_STALE', status: 412 });

    // T79 handover receipts per consumer
    await recordHandoverReceipt(pool, {
      businessKey: 'batch:79',
      consumerId: 'zone.archives',
      payloadRef: 'depot://sha256:aaa/x.csv',
      state: 'HANDLED',
      resultRef: 'archived-1',
    });
    const hB = await recordHandoverReceipt(pool, {
      businessKey: 'batch:79',
      consumerId: 'zone.depot',
      payloadRef: 'depot://sha256:aaa/x.csv',
      state: 'RECEIVED',
    });
    const hC = await recordHandoverReceipt(pool, {
      businessKey: 'batch:79',
      consumerId: 'im.owner',
      payloadRef: 'depot://sha256:aaa/x.csv',
      state: 'BLOCKED',
    });
    expect((await redeliverHandover(pool, hB.handover_id)).action).toBe('CHECK_EXISTING');
    expect((await redeliverHandover(pool, hC.handover_id)).action).toBe('REDELIVERED');
    const chkC = await recheckHandover(pool, hC.handover_id, { state: 'HANDLED', resultRef: 'sent-c' });
    expect(chkC.siblings.allRequiredHandled).toBe(false);
    const chkB = await recheckHandover(pool, hB.handover_id, { state: 'HANDLED', resultRef: 'done-b' });
    expect(chkB.siblings.allRequiredHandled).toBe(true);
  });

  it('enforces single-use review evidence (T64), single successor wait (T73), async jobs, and campaign merge/run controls', async () => {
    const taskRes = await pool.query<{ task_id: string }>(
      `INSERT INTO tasks (title, target_zone_id, assigned_agent_id, status, objective_spec)
       VALUES ('ev-task', 'zone.citadel', 'mayor', 'VERIFY_PENDING', '{}'::jsonb) RETURNING task_id`,
    );
    const taskId = taskRes.rows[0]!.task_id;
    const ev = await issueReviewEvidence(pool, {
      taskId,
      reviewerKind: 'RULE',
      reviewerRef: 'rule.v1',
      taskRev: 1,
      criteria: { mustExist: true },
      subjectKind: 'TASK',
      subjectPayload: { rows: 5 },
      outcome: { verdict: 'APPROVE' },
    });
    const consumed = await consumeReviewEvidence(pool, ev.evidence_id, {
      taskRev: 1,
      criteriaHash: ev.criteria_hash,
      subjectHash: ev.subject_hash,
    });
    expect(consumed.consumed_at).not.toBeNull();
    await expect(
      consumeReviewEvidence(pool, ev.evidence_id, {
        taskRev: 1,
        criteriaHash: ev.criteria_hash,
        subjectHash: ev.subject_hash,
      }),
    ).rejects.toMatchObject({ code: 'EVIDENCE_ALREADY_CONSUMED' });

    const w1 = await createWait(pool, {
      subjectRef: 'task:' + taskId,
      kind: 'DEP_WAIT',
      conditionSpec: {},
      deadline: new Date(Date.now() + 60_000),
      ownerRef: 'mayor',
      resumeKey: 'unique-resume-73',
    });
    const sat = await recheckWait(pool, w1.wait_id, { satisfied: true, successorRef: 'succ-1' });
    expect(sat.successorCreated).toBe(true);

    const jobRes = await pool.query<{ job_id: string }>(
      `INSERT INTO async_jobs (task_id, zone_id, handle, backend_key, state, start_key)
       VALUES ($1, 'zone.foundry', 'h-1', 'local', 'RUNNING', 'start-job-1') RETURNING job_id`,
      [taskId],
    );
    const refreshed = await refreshAsyncJob(pool, jobRes.rows[0]!.job_id);
    expect(refreshed.state).toBe('RUNNING');
    const cancelled = await cancelAsyncJob(pool, jobRes.rows[0]!.job_id);
    expect(cancelled.state).toBe('CANCELLED');

    // Campaign merge + run pause/resume/cancel
    const g1 = await createCampaign(pool, { title: 'g1', userRawGoal: 'goal 1', ownerAgentId: 'mayor' });
    const g2 = await createCampaign(pool, { title: 'g2', userRawGoal: 'goal 2', ownerAgentId: 'mayor' });
    const p: PlanGraph = {
      version: 1,
      entry: 't1',
      nodes: [
        { id: 't1', kind: 'TASK', zone: 'zone.citadel', capability: 'state.read', accept: 'ok' },
        { id: 'e1', kind: 'END', result: 'SUCCESS' },
        { id: 'e2', kind: 'END', result: 'FAILURE' },
      ],
      edges: [
        ['t1', 'ok', 'e1'],
        ['t1', 'error', 'e2'],
      ],
    };
    await publishPlan(pool, g1.campaign_id, p, 'mayor');
    const prev = await previewCampaignMerge(pool, g1.campaign_id, g2.campaign_id);
    await cancelCampaignMerge(pool, g1.campaign_id);
    await previewCampaignMerge(pool, g1.campaign_id, g2.campaign_id);
    const merged = await mergeCampaigns(pool, g1.campaign_id, {
      sourceCampaignId: g2.campaign_id,
      previewDigest: prev.previewDigest,
    });
    expect(merged.source.status).toBe('MERGED');

    const run = await startRun({ pool, dispatch: noopDispatch }, { campaignId: g1.campaign_id, triggerSource: 'MANUAL' });
    const paused = await pauseRun(pool, run.runId);
    expect(paused.status).toBe('PAUSED');
    const resumed = await resumeRun({ pool, dispatch: noopDispatch }, run.runId);
    expect(resumed.run['status']).toBe('RUNNING');
    const runCancelled = await cancelRun(pool, run.runId);
    expect(runCancelled.status).toBe('CANCELLED');
  });
});
