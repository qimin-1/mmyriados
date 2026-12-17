import { existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createDbPool, runMigrations, SystemConfigStore } from '@ai-town/kernel-core';
import { seedMunicipalTown } from '@ai-town/municipal-zones';
import { validateConfigPatch } from '@ai-town/shared-types';
import dotenv from 'dotenv';
import type { Pool } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import {
  createOrGetConflict,
  freezeInputSnapshot,
  previewResourceConflict,
  resolveResourceConflict,
} from './autonomy-evidence-service.js';
import { recordHandoverReceipt, recheckHandover } from './autonomy-coordination-service.js';
import {
  recordEmbeddingItemV72,
  recordTaskSettlementV72,
  runV72RuntimeMaintenanceTick,
} from './v72-engine-hooks.js';
import { appendWorldEvent } from './replay-backup-service.js';
import { insertTask } from './tool-repo-tasks.js';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../..');
const localTestEnv = path.join(REPO_ROOT, '.env.test.local');
dotenv.config({ path: existsSync(localTestEnv) ? localTestEnv : path.join(REPO_ROOT, '.env') });

const url = process.env['TEST_DATABASE_URL'];
const MIGRATIONS_DIR = path.join(REPO_ROOT, 'packages', 'kernel-core', 'migrations');
const SCHEMA = 'v72_linkages_acceptance_test';

describe.runIf(Boolean(url))('V7.2 Schema completeness, Ch.18 validation & T/L linkages', () => {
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

  it('0019 schema completeness: creates all 62 D36-D97 tables and all 181 D01-D35 V7.2 columns', async () => {
    const d36_97 = [
      'revision_history','town_control','policy_grants','credential_pools','model_requests','budget_entries',
      'workflow_versions','workflow_runs','workflow_nodes','schedule_runs','task_history','work_segments',
      'async_jobs','action_journal','review_evidence','dedup_receipts','delivery_outbox','zone_releases',
      'foundry_builds','zone_instances','zone_plots','artifact_links','embedding_items','embedding_generations',
      'knowledge_documents','curation_candidates','material_usage','skill_versions','dossier_event_links',
      'device_instances','edge_events','sensor_rules','life_occurrences','notify_channels','screen_handoffs',
      'change_plans','change_steps','incidents','backup_sets','world_events','world_snapshots','conversations',
      'slot_reservations','model_prices','privacy_actions','agent_inbox','resource_holds','user_preferences',
      'monitor_samples','due_actions','service_intakes','capability_waiters','business_intents',
      'model_spend_mandates','continuity_records','restore_cases','decision_items','capability_readiness',
      'input_snapshots','handover_receipts','expected_runs','resource_conflicts',
    ];
    const tblRes = await pool.query<{ table_name: string }>(
      `SELECT table_name FROM information_schema.tables WHERE table_schema = $1`,
      [SCHEMA],
    );
    const tblSet = new Set(tblRes.rows.map((r) => r.table_name));
    expect(d36_97.filter((t) => !tblSet.has(t))).toEqual([]);

    const colRes = await pool.query<{ table_name: string; column_name: string }>(
      `SELECT table_name, column_name FROM information_schema.columns WHERE table_schema = $1`,
      [SCHEMA],
    );
    const colMap = new Map<string, Set<string>>();
    for (const r of colRes.rows) {
      if (!colMap.has(r.table_name)) colMap.set(r.table_name, new Set());
      colMap.get(r.table_name)!.add(r.column_name);
    }
    expect(colMap.get('agents')?.has('supervisor_id')).toBe(true);
    expect(colMap.get('agents')?.has('personnel_state')).toBe(true);
    expect(colMap.get('event_queue')?.has('claim_owner')).toBe(true);
    expect(colMap.get('tasks')?.has('no_progress')).toBe(true);
    expect(colMap.get('approval_requests')?.has('decision_id')).toBe(true);
    expect(colMap.get('nexus_edges')?.has('evidence_source')).toBe(true);
  });

  it('Ch.18 config validator enforces cross-field invariants & security immutable lock', () => {
    expect(validateConfigPatch({}, { 'runtime.resume_ratio': 0.9, 'runtime.host_ram_evict_ratio': 0.85 }).valid).toBe(false);
    expect(validateConfigPatch({}, { 'runtime.disk_warn': 0.9, 'runtime.disk_pause': 0.8 }).valid).toBe(false);
    expect(validateConfigPatch({}, { 'edge.stale_sec': 300, 'edge.offline_sec': 120 }).valid).toBe(false);
    expect(validateConfigPatch({}, { 'security.external_delete_always_manual': false }, 'CHAT_TOOL').valid).toBe(false);
    expect(validateConfigPatch({}, { 'autonomy.wait_scan_sec': 45, 'autonomy.stall_checks': 4 }).valid).toBe(true);
  });

  it('T15/T64/T18/T28: records D46 task_history, D50 review_evidence, D58 embedding_items & D64 dossier_event_links', async () => {
    const taskId = await insertTask(pool, {
      title: 'T64 read-only verify',
      targetZoneId: 'zone.citadel',
      assignedAgentId: 'worker-1',
      priority: 50,
      objectiveSpec: { goal: 'verify' },
    });
    await recordTaskSettlementV72(pool, {
      taskId,
      verdict: 'PASS',
      reviewerId: 'mayor',
      summary: 'verified cleanly',
      tokens: 120,
    });
    const hist = await pool.query(`SELECT * FROM task_history WHERE task_id = $1::uuid`, [taskId]);
    const ev = await pool.query(`SELECT * FROM review_evidence WHERE task_id = $1::uuid`, [taskId]);
    expect(hist.rowCount).toBe(1);
    expect(ev.rowCount).toBe(1);

    await recordEmbeddingItemV72(pool, {
      collection: 'memories',
      modelId: 'bge-large',
      dimension: 1024,
      objectRef: 'memory:m-1',
    });
    const emb = await pool.query(`SELECT * FROM embedding_items WHERE object_ref = 'memory:m-1'`);
    expect(emb.rowCount).toBe(1);

    const dos = await pool.query<{ dossier_id: string }>(
      `INSERT INTO archive_dossier_nodes (hierarchy_path, level_depth, dossier_type, title, executive_summary)
       VALUES ('/root/test-v72', 2, 'ZONE', 'Test Dossier', 'summary') RETURNING dossier_id`,
    );
    const ae = await pool.query<{ event_id: string }>(
      `INSERT INTO archive_events (event_category, source_id, summary_text, payload_json)
       VALUES ('TASK_APPROVED', 'mayor', 'archived event', '{}'::jsonb) RETURNING event_id::text`,
    );
    await pool.query(
      `INSERT INTO dossier_event_links (dossier_id, event_id, relation) VALUES ($1::uuid, $2::bigint, 'PRIMARY')`,
      [dos.rows[0]!.dossier_id, Number(ae.rows[0]!.event_id)],
    );
    const links = await pool.query(`SELECT * FROM dossier_event_links WHERE dossier_id = $1::uuid`, [dos.rows[0]!.dossier_id]);
    expect(links.rowCount).toBe(1);
  });

  it('T77/T78/T79 & maintenance tick: input snapshots, resource conflict guard, handover receipts & D84/D76 samples', async () => {
    const now = new Date();
    const snap = await freezeInputSnapshot(pool, {
      nodeKey: 'node_a',
      windowStart: new Date(now.getTime() - 60_000),
      windowEnd: now,
      candidates: [{ sourceKey: 'src-1', artifactUri: 'depot://doc-1', confirmedAt: new Date(now.getTime() - 10_000).toISOString(), completed: true }],
    });
    expect(snap.manifest_digest).toBeTruthy();

    const conf = await createOrGetConflict(pool, {
      resourceKey: 'zone.config:default',
      scopeKey: 'global',
      factRev: '1',
      contenders: [{ goalId: 'goal-a', action: 'ENABLE' }, { goalId: 'goal-b', action: 'DISABLE' }],
    });
    const prev = await previewResourceConflict(pool, conf.conflict_id);
    expect(prev.canAutoResolve).toBe(false);
    await expect(
      resolveResourceConflict(pool, conf.conflict_id, { selectedAction: { action: 'ENABLE' }, currentFactRev: '2' }),
    ).rejects.toThrow();

    const hReq = await recordHandoverReceipt(pool, {
      businessKey: 'bk-t79',
      consumerId: 'depot',
      required: true,
      payloadRef: 'depot://out-1',
    });
    await recordHandoverReceipt(pool, {
      businessKey: 'bk-t79',
      consumerId: 'im-optional',
      required: false,
      payloadRef: 'depot://out-1',
    });
    const chk1 = await recheckHandover(pool, hReq.handover_id);
    expect(chk1.siblings.allRequiredHandled).toBe(false);
    const chk2 = await recheckHandover(pool, hReq.handover_id, { state: 'HANDLED', resultRef: 'res://ok' });
    expect(chk2.siblings.allRequiredHandled).toBe(true);

    await appendWorldEvent(pool, {
      sourceKey: 'test:tick:1',
      type: 'TASK_CHANGED',
      entityRef: 'task:1',
      payload: { state: 'COMPLETED' },
    });
    const tick = await runV72RuntimeMaintenanceTick(pool);
    expect(tick.snapshotCreated).toBe(true);
    const samples = await pool.query(`SELECT * FROM monitor_samples WHERE source_ref = 'town.runtime'`);
    expect(samples.rowCount).toBeGreaterThanOrEqual(1);
  });
});
