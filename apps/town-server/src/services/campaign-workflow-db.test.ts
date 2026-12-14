/**
 * Campaign lifecycle, runs and the duty list against a real PostgreSQL.
 *
 * These rules are SQL-shaped (guarded transitions, unique trigger keys, node states
 * derived from task rows), so a mocked pool can only test their wording. The suite
 * builds its own schema, seeds the municipal town and drops the schema afterwards,
 * exactly like the other integration suites.
 */
import { existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createDbPool, runMigrations, SystemConfigStore } from '@ai-town/kernel-core';
import { seedMunicipalTown } from '@ai-town/municipal-zones';
import type { PlanGraph } from '@ai-town/workflow';
import dotenv from 'dotenv';
import type { Pool } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  CampaignError,
  campaignReadiness,
  createCampaign,
  getCampaign,
  publishPlan,
  transitionCampaign,
  type CreateCampaignInput,
} from './campaign-service.js';
import { listExpectedRuns, recoverExpectedRun, syncExpectedRuns } from './expected-runs.js';
import { startRun, syncRun, type DispatchPort } from './workflow-runner.js';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../..');
const localTestEnv = path.join(REPO_ROOT, '.env.test.local');
dotenv.config({
  path: existsSync(localTestEnv) ? localTestEnv : path.join(REPO_ROOT, '.env'),
});

const url = process.env['TEST_DATABASE_URL'];
const MIGRATIONS_DIR = path.join(REPO_ROOT, 'packages', 'kernel-core', 'migrations');
const SCHEMA = 'p4_campaign_test';

const PLAN: PlanGraph = {
  version: 1,
  entry: 'work',
  nodes: [
    { id: 'work', kind: 'TASK', zone: 'zone.citadel', capability: 'state.read', accept: 'artifact exists' },
    { id: 'finish', kind: 'END', result: 'SUCCESS' },
    { id: 'fail', kind: 'END', result: 'FAILURE' },
  ],
  edges: [
    ['work', 'ok', 'finish'],
    ['work', 'error', 'fail'],
  ],
};

const noopDispatch: DispatchPort = { async enqueueTaskDispatch() {} };

describe.runIf(Boolean(url))('campaigns, runs and expected runs on a real database', () => {
  let admin!: Pool;
  let pool!: Pool;
  let seq = 0;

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

  async function newGoal(overrides: Partial<CreateCampaignInput> = {}) {
    seq += 1;
    return createCampaign(pool, {
      title: `p4-test goal ${seq}`,
      userRawGoal: '每天汇总设备离线情况，恢复了就不用再提醒',
      ownerAgentId: 'mayor',
      reviewAt: new Date('2026-12-20T09:00:00Z'),
      ...overrides,
    });
  }

  it('walks DRAFT -> ACTIVE -> PAUSED -> ACTIVE -> COMPLETED and refuses illegal edges', async () => {
    const goal = await newGoal();
    expect(goal.status).toBe('DRAFT');
    expect(goal.version).toBe(1);

    const published = await publishPlan(pool, goal.campaign_id, PLAN, 'mayor');
    expect(published.planVersion).toBe(1);
    expect(published.campaign.status).toBe('ACTIVE');

    const paused = await transitionCampaign(pool, goal.campaign_id, 'pause', {
      expectedVersion: published.campaign.version,
    });
    expect(paused.status).toBe('PAUSED');

    const resumed = await transitionCampaign(pool, goal.campaign_id, 'resume');
    expect(resumed.status).toBe('ACTIVE');

    const finished = await transitionCampaign(pool, goal.campaign_id, 'finish', {
      reason: 'owner ended the goal',
    });
    expect(finished.status).toBe('COMPLETED');
    expect(finished.closed_reason).toBe('owner ended the goal');
    expect(finished.version).toBe(resumed.version + 1);

    await expect(transitionCampaign(pool, goal.campaign_id, 'cancel')).rejects.toMatchObject({
      code: 'CAMPAIGN_STATE_CONFLICT',
    });
  });

  it('rejects a stale version instead of overwriting a newer state', async () => {
    const goal = await newGoal();
    await expect(
      transitionCampaign(pool, goal.campaign_id, 'pause', { expectedVersion: goal.version + 5 }),
    ).rejects.toMatchObject({ code: 'CAMPAIGN_VERSION_CONFLICT' });
  });

  it('refuses a plan that does not compile and says which node is wrong', async () => {
    const goal = await newGoal();
    const broken: PlanGraph = {
      version: 1,
      entry: 'work',
      nodes: [{ id: 'work', kind: 'TASK', zone: 'zone.citadel', accept: 'x' }],
      edges: [],
    };
    let caught: unknown = null;
    try {
      await publishPlan(pool, goal.campaign_id, broken, 'mayor');
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(CampaignError);
    const error = caught as CampaignError;
    expect(error.code).toBe('CAMPAIGN_PLAN_INVALID');
    expect(JSON.stringify(error.detail)).toContain('NODE_NO_EXIT');
  });

  it('creates one real task per run, dedupes the trigger key and follows the task to the end', async () => {
    const goal = await newGoal();
    await publishPlan(pool, goal.campaign_id, PLAN, 'mayor');

    const first = await startRun({ pool, dispatch: noopDispatch }, {
      campaignId: goal.campaign_id,
      triggerSource: 'MANUAL',
      triggerKey: `manual-${seq}`,
    });
    expect(first.created).toBe(true);
    expect(first.createdTasks).toBe(1);

    const tasks = await pool.query<{ task_id: string; status: string; run_id: string; node_id: string }>(
      `SELECT task_id, status, run_id, node_id FROM tasks WHERE campaign_id = $1`,
      [goal.campaign_id],
    );
    expect(tasks.rowCount).toBe(1);
    expect(tasks.rows[0]).toMatchObject({ run_id: first.runId, node_id: 'work', status: 'QUEUED' });

    // A QUEUE policy holds the second attempt behind the open run.
    const queued = await startRun({ pool, dispatch: noopDispatch }, {
      campaignId: goal.campaign_id,
      triggerSource: 'MANUAL',
    });
    expect(queued).toMatchObject({ created: false, queued: true, runId: first.runId });

    // Same trigger key is the same run, not a second one.
    const replay = await startRun({ pool, dispatch: noopDispatch }, {
      campaignId: goal.campaign_id,
      triggerSource: 'MANUAL',
      triggerKey: `manual-${seq}`,
    });
    expect(replay).toMatchObject({ created: false, runId: first.runId });

    // The task finishes -> sync closes the node -> the END node is reached.
    await pool.query(
      `UPDATE tasks SET status = 'COMPLETED', completed_at = NOW() WHERE task_id = $1`,
      [tasks.rows[0]!.task_id],
    );
    const synced = await syncRun({ pool, dispatch: noopDispatch }, first.runId);
    expect(synced).not.toBeNull();
    expect(synced!.run['status']).toBe('SUCCEEDED');
    const nodes = synced!.nodes as Array<{ node_id: string; status: string }>;
    expect(nodes.find((node) => node.node_id === 'work')?.status).toBe('SUCCEEDED');
    expect(nodes.find((node) => node.node_id === 'finish')?.status).toBe('SUCCEEDED');
    // The untaken failure branch is not left PENDING forever.
    expect(nodes.find((node) => node.node_id === 'fail')?.status).toBe('SKIPPED');

    const detail = await getCampaign(pool, goal.campaign_id);
    expect(detail?.counts.tasks).toBe(1);
    expect(detail?.counts.openRuns).toBe(0);
  });

  it('reports readiness from facts: missing review and trigger are LIMITED, not READY', async () => {
    const goal = await newGoal({
      reviewAt: null,
      triggerSpec: {},
    });
    await publishPlan(pool, goal.campaign_id, PLAN, 'mayor');
    const readiness = await campaignReadiness(pool, goal.campaign_id);
    expect(readiness).not.toBeNull();
    expect(readiness!.overall).toBe('LIMITED');
    const byKey = new Map(readiness!.checks.map((check) => [check.key, check.state]));
    expect(byKey.get('plan')).toBe('PASS');
    expect(byKey.get('owner')).toBe('PASS');
    expect(byKey.get('capability')).toBe('PASS');
    expect(byKey.get('review')).toBe('LIMITED');
    expect(byKey.get('trigger')).toBe('LIMITED');
  });

  it('enumerates expected periods, marks missed ones and recovers exactly one', async () => {
    const goal = await newGoal({
      triggerSpec: { kind: 'CRON', expr: '0 18 * * *', streamKey: 'daily' },
    });
    await publishPlan(pool, goal.campaign_id, PLAN, 'mayor');

    const now = new Date('2026-12-15T04:00:00Z'); // 12:00 Asia/Shanghai
    const synced = await syncExpectedRuns(pool, {
      now,
      lookbackDays: 2,
      horizonDays: 1,
      ownerTimezone: 'Asia/Shanghai',
      campaignId: goal.campaign_id,
    });
    expect(synced.inserted).toBe(3); // 13th, 14th, 15th at 18:00 local
    expect(synced.missed).toBe(2); // the 13th and 14th already passed

    const missed = await listExpectedRuns(pool, {
      status: 'MISSED',
      campaignId: goal.campaign_id,
    });
    expect(missed.length).toBe(2);
    const target = missed.find((row) => String(row['period_key']).startsWith('2026-12-13'))!;
    expect(target).toBeDefined();

    const recovered = await recoverExpectedRun(
      { pool, dispatch: noopDispatch },
      String(target['expected_id']),
    );
    expect(recovered.created).toBe(true);

    await expect(
      recoverExpectedRun({ pool, dispatch: noopDispatch }, String(target['expected_id'])),
    ).rejects.toMatchObject({ code: 'EXPECTED_ALREADY_BOUND' });

    // Finish the recovered run's task and re-sync: the period becomes COMPLETED.
    await pool.query(
      `UPDATE tasks SET status = 'COMPLETED', completed_at = NOW()
        WHERE run_id = $1`,
      [recovered.runId],
    );
    await syncRun({ pool, dispatch: noopDispatch }, recovered.runId);
    await syncExpectedRuns(pool, {
      now,
      lookbackDays: 2,
      horizonDays: 1,
      ownerTimezone: 'Asia/Shanghai',
      campaignId: goal.campaign_id,
    });
    const after = await listExpectedRuns(pool, { campaignId: goal.campaign_id });
    const completed = after.filter((row) => row['status'] === 'COMPLETED');
    expect(completed.length).toBe(1);
    expect(String(completed[0]!['period_key'])).toContain('2026-12-13');
  });

  it('refuses a run for a paused goal', async () => {
    const goal = await newGoal();
    await publishPlan(pool, goal.campaign_id, PLAN, 'mayor');
    await transitionCampaign(pool, goal.campaign_id, 'pause');
    await expect(
      startRun({ pool, dispatch: noopDispatch }, {
        campaignId: goal.campaign_id,
        triggerSource: 'MANUAL',
      }),
    ).rejects.toMatchObject({ code: 'CAMPAIGN_NOT_RUNNABLE' });
  });
});
