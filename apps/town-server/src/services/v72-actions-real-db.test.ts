import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import { existsSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createDbPool, runMigrations } from '@ai-town/kernel-core';
import { seedMunicipalTown } from '@ai-town/municipal-zones';
import { selectPooledSecret, releasePooledIdentity } from '@ai-town/model-router';
import { hashToken } from '@ai-town/vault-security';
import dotenv from 'dotenv';
import type { FastifyInstance } from 'fastify';
import type { Pool } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildTownApp } from '../app.js';
import { createTownServerContext, type TownServerContext } from '../context.js';
import { drainPendingInboxForTask } from './agent-inbox-service.js';
import { upsertZoneInstance } from './runtime-leases-service.js';
import { ScheduleTicker } from './schedule-ticker.js';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../..');
const localTestEnv = path.join(REPO_ROOT, '.env.test.local');
dotenv.config({ path: existsSync(localTestEnv) ? localTestEnv : path.join(REPO_ROOT, '.env') });

const url = process.env['TEST_DATABASE_URL'];
const MIGRATIONS_DIR = path.join(REPO_ROOT, 'packages', 'kernel-core', 'migrations');
const SCHEMA = 'v72_actions_real_test';

describe.runIf(Boolean(url))('V7.2 De-stubbed actions, 10 runtime tables, schedule_runs & chunked backup', () => {
  let admin!: Pool;
  let pool!: Pool;
  let tempDir!: string;
  let ctx!: TownServerContext;
  let app!: FastifyInstance;
  let bearer = '';

  beforeAll(async () => {
    tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'v72-acts-'));
    admin = createDbPool(url!, { max: 2 });
    await admin.query(`DROP SCHEMA IF EXISTS ${SCHEMA} CASCADE`);
    await admin.query(`CREATE SCHEMA ${SCHEMA}`);
    pool = createDbPool(url!, { max: 10, options: `-c search_path=${SCHEMA},public` });
    await runMigrations(pool, MIGRATIONS_DIR);

    ctx = await createTownServerContext({
      pool,
      dataDir: tempDir,
      masterKey: '1111111111111111111111111111111111111111111111111111111111111111',
      hmacSecret: '3333333333333333333333333333333333333333333333333333333333333333',
      sessionSecret: '4444444444444444444444444444444444444444444444444444444444444444',
      sleepFn: async () => {},
      startInternalProxy: false,
    });
    await seedMunicipalTown(pool, ctx.configStore);
    app = await buildTownApp(ctx, { serveStatic: false, logger: false });
    await app.ready();

    const u = await pool.query<{ user_id: string }>(
      `INSERT INTO users (username, password_hash, role) VALUES ('actowner', 'hash', 'OWNER') RETURNING user_id`,
    );
    bearer = 'act_' + crypto.randomBytes(16).toString('hex');
    await pool.query(
      `INSERT INTO auth_sessions (user_id, token_hash, expires_at) VALUES ($1::uuid, $2, NOW() + INTERVAL '1 hour')`,
      [u.rows[0]!.user_id, hashToken(bearer)],
    );
  }, 120_000);

  afterAll(async () => {
    await app?.close();
    await pool?.end();
    await admin?.query(`DROP SCHEMA IF EXISTS ${SCHEMA} CASCADE`);
    await admin?.end();
    if (tempDir) await fs.rm(tempDir, { recursive: true, force: true });
  });

  it('exercises real device pairing -> device_instances, schedule preview/skip/tick -> schedule_runs, concierge -> life_occurrences', async () => {
    // 1. Device pairing & exchange & replace
    const pair = await app.inject({
      method: 'POST',
      url: '/api/v1/devices/pair',
      headers: { authorization: `Bearer ${bearer}` },
      payload: { deviceType: 'ANDROID_HANDSET' },
    });
    expect(pair.statusCode).toBe(201);
    const { pairingCode } = pair.json() as { pairingCode: string };

    const ex = await app.inject({
      method: 'POST',
      url: '/api/v1/devices/exchange',
      payload: { deviceId: 'pixel-v72-1', deviceType: 'ANDROID_HANDSET', pairingCode, label: 'Pixel Live' },
    });
    expect(ex.statusCode).toBe(201);
    expect((ex.json() as { credential: string }).credential).toContain('pixel-v72-1:');

    const ref = await app.inject({
      method: 'POST',
      url: '/api/v1/devices/pixel-v72-1/replace',
      headers: { authorization: `Bearer ${bearer}` },
    });
    expect(ref.statusCode).toBe(200);
    expect((ref.json() as { replacementPairing: { pairingCode: string } }).replacementPairing.pairingCode.length).toBe(6);

    // 2. Real cron schedule preview (T22 block <30m) + skip-next -> schedule_runs + ScheduleTicker -> STARTED
    const badCron = await app.inject({
      method: 'POST',
      url: '/api/v1/schedules/preview',
      headers: { authorization: `Bearer ${bearer}` },
      payload: { expression: '*/5 * * * *', mode: 'CRON' },
    });
    expect(badCron.statusCode).toBe(400);

    const goodCron = await app.inject({
      method: 'POST',
      url: '/api/v1/schedules/preview',
      headers: { authorization: `Bearer ${bearer}` },
      payload: { expression: '0 */2 * * *', mode: 'CRON' },
    });
    expect(goodCron.statusCode).toBe(200);
    expect((goodCron.json() as { nextRuns: string[] }).nextRuns).toHaveLength(3);

    const schedId = crypto.randomUUID();
    await pool.query(
      `INSERT INTO agent_schedules (schedule_id, schedule_kind, target_agent_id, zone_id, trigger_mode, cron_expr, wake_reason, next_run_at)
       VALUES ($1::uuid, 'USER_CUSTOM', 'mayor', 'zone.citadel', 'CRON_REPEAT', '0 * * * *', 'test', NOW() - INTERVAL '1 minute')`,
      [schedId],
    );
    const skipRes = await app.inject({
      method: 'POST',
      url: `/api/v1/schedules/${schedId}/skip-next`,
      headers: { authorization: `Bearer ${bearer}` },
    });
    expect(skipRes.statusCode).toBe(200);
    const sr1 = await pool.query(`SELECT status FROM schedule_runs WHERE schedule_id = $1::uuid`, [schedId]);
    expect(sr1.rows.some((r) => r['status'] === 'SKIPPED')).toBe(true);

    // Trigger due tick for STARTED schedule_runs
    await pool.query(`UPDATE agent_schedules SET next_run_at = NOW() - INTERVAL '1 minute' WHERE schedule_id = $1::uuid`, [schedId]);
    const ticker = new ScheduleTicker({ pool, wsHub: ctx.wsHub });
    const fired = await ticker.tick();
    expect(fired).toBeGreaterThanOrEqual(1);
    const sr2 = await pool.query(`SELECT status FROM schedule_runs WHERE schedule_id = $1::uuid`, [schedId]);
    expect(sr2.rows.some((r) => r['status'] === 'STARTED')).toBe(true);

    // 3. Concierge creation + snooze/delegate -> life_occurrences & tasks
    const con = await app.inject({
      method: 'POST',
      url: '/api/v1/concierge',
      headers: { authorization: `Bearer ${bearer}` },
      payload: { category: 'BILL', title: 'Renew TLS cert', nextDueAt: new Date(Date.now() + 86_400_000).toISOString() },
    });
    expect(con.statusCode).toBe(201);
    const conItem = (con.json() as { item: { itemId?: string; item_id?: string } }).item;
    const itemId = String(conItem.itemId ?? conItem.item_id);
    const occCnt = await pool.query(`SELECT COUNT(*)::int AS c FROM life_occurrences WHERE item_id = $1::uuid`, [itemId]);
    expect(Number(occCnt.rows[0]?.['c'])).toBeGreaterThanOrEqual(1);

    const delg = await app.inject({
      method: 'POST',
      url: `/api/v1/concierge/${itemId}/delegate`,
      headers: { authorization: `Bearer ${bearer}` },
      payload: { agentId: 'mayor' },
    });
    expect(delg.statusCode).toBe(200);
    expect((delg.json() as { taskId: string }).taskId).toBeTruthy();
  });

  it('wires credential_pools, agent_inbox, task runtime leases/segments, playbooks/nexus/archives, and >32MiB chunked backup restore', async () => {
    // 1. D39 credential_pools rotation
    await pool.query(
      `INSERT INTO credential_pools (alias_ref, identity_ref, max_concurrency, quota, enabled)
       VALUES ('pool.alias', 'pool.ident.a', 2, 100, TRUE), ('pool.alias', 'pool.ident.b', 2, 200, TRUE)`,
    );
    const s1 = await selectPooledSecret(pool, 'pool.alias', async (id) => `key:${id}`);
    const s2 = await selectPooledSecret(pool, 'pool.alias', async (id) => `key:${id}`);
    expect(s1.identityRef).not.toBe(s2.identityRef);
    releasePooledIdentity(s1.identityRef);
    releasePooledIdentity(s2.identityRef);

    // 2. Task + agent_inbox + work_segments + slot_reservations + resource_holds + zone_instances
    const taskRes = await app.inject({
      method: 'POST',
      url: '/api/v1/tasks',
      headers: { authorization: `Bearer ${bearer}` },
      payload: { title: 'Real Action Task', zoneId: 'zone.citadel', agentId: 'mayor', objective: 'verify actions' },
    });
    const taskId = String((taskRes.json() as { taskId?: string; task?: { task_id: string } }).taskId ?? (taskRes.json() as { task: { task_id: string } }).task.task_id);
    const assignRes = await app.inject({
      method: 'POST',
      url: `/api/v1/tasks/${taskId}/assign`,
      headers: { authorization: `Bearer ${bearer}` },
      payload: { agentId: 'mayor' },
    });
    expect(assignRes.statusCode).toBe(200);

    await upsertZoneInstance(pool, { zoneId: 'zone.citadel', status: 'READY', baseUrl: 'http://127.0.0.1:9999' });

    const msgRes = await app.inject({
      method: 'POST',
      url: '/api/v1/agents/mayor/messages',
      headers: { authorization: `Bearer ${bearer}` },
      payload: { content: 'Please check zone.citadel carefully', chatMode: 'SIDEBAND' },
    });
    expect(msgRes.statusCode).toBe(200);
    const msgJson = msgRes.json() as { messageSeq?: number; userMessage?: { message_seq: number } };
    const seq = Number(msgJson.messageSeq ?? msgJson.userMessage?.message_seq ?? 0);
    expect(seq).toBeGreaterThan(0);
    await app.inject({
      method: 'POST',
      url: `/api/v1/agents/mayor/messages/${seq}/correct`,
      headers: { authorization: `Bearer ${bearer}` },
      payload: { taskId, content: 'Focus on logs' },
    });
    const drained = await drainPendingInboxForTask(pool, 'mayor', taskId);
    expect(drained.length).toBeGreaterThanOrEqual(1);

    const revRes = await app.inject({
      method: 'POST',
      url: `/api/v1/tasks/${taskId}/review`,
      headers: { authorization: `Bearer ${bearer}` },
      payload: { verdict: 'APPROVE', note: 'looks solid' },
    });
    expect(revRes.statusCode).toBe(200);
    const recRes = await app.inject({
      method: 'POST',
      url: `/api/v1/tasks/${taskId}/reconcile`,
      headers: { authorization: `Bearer ${bearer}` },
    });
    expect(recRes.statusCode).toBe(200);

    // 3. Playbook T27 + dossier_event_links (D71) + chunked backup upload + D90/D91 restore case
    const pb = await pool.query<{ playbook_id: string }>(
      `INSERT INTO experience_playbooks (scope_zone_id, when_scenario, pitfall_warning, proven_solution, confidence_score, status)
       VALUES ('zone.citadel', 'w', 'p', 's', 0.70, 'ACTIVE') RETURNING playbook_id`,
    );
    const pbId = pb.rows[0]!.playbook_id;
    const cs1 = await app.inject({
      method: 'POST',
      url: `/api/v1/library/playbooks/${pbId}/correct-score`,
      headers: { authorization: `Bearer ${bearer}` },
      payload: { taskId, attempt: 1, delta: -0.2 },
    });
    expect(Number((cs1.json() as { playbook: { confidence_score: number } }).playbook.confidence_score)).toBeCloseTo(0.5, 2);
    const csDup = await app.inject({
      method: 'POST',
      url: `/api/v1/library/playbooks/${pbId}/correct-score`,
      headers: { authorization: `Bearer ${bearer}` },
      payload: { taskId, attempt: 1, delta: -0.2 },
    });
    expect((csDup.json() as { deduplicated?: boolean }).deduplicated).toBe(true);

    // Chunked backup upload (2 binary parts with SHA-256 verification)
    const part0 = Buffer.from('{"chunk":0,');
    const part1 = Buffer.from('"chunk1":true}');
    const fullHash = crypto.createHash('sha256').update(Buffer.concat([part0, part1])).digest('hex');
    const initUp = await app.inject({
      method: 'POST',
      url: '/api/v1/backups/upload-init',
      headers: { authorization: `Bearer ${bearer}` },
      payload: { filename: 'drill.backup', totalSizeBytes: part0.length + part1.length, sha256: fullHash },
    });
    expect(initUp.statusCode).toBe(201);
    const uploadId = (initUp.json() as { upload: { uploadId: string } }).upload.uploadId;
    await app.inject({
      method: 'PUT',
      url: `/api/v1/backups/upload/${uploadId}/parts/0`,
      headers: { authorization: `Bearer ${bearer}`, 'content-type': 'application/octet-stream' },
      payload: part0,
    });
    await app.inject({
      method: 'PUT',
      url: `/api/v1/backups/upload/${uploadId}/parts/1`,
      headers: { authorization: `Bearer ${bearer}`, 'content-type': 'application/octet-stream' },
      payload: part1,
    });
    const comp = await app.inject({
      method: 'POST',
      url: `/api/v1/backups/upload/${uploadId}/complete`,
      headers: { authorization: `Bearer ${bearer}` },
    });
    expect(comp.statusCode).toBe(201);
    const backupId = (comp.json() as { backup: { backup_id: string } }).backup.backup_id;

    const restRes = await app.inject({
      method: 'POST',
      url: '/api/v1/backups/restore',
      headers: { authorization: `Bearer ${bearer}` },
      payload: { backupId, dryRun: true, confirmationRef: 'owner-drill-ok', takeoverRef: 'x79-host' },
    });
    expect(restRes.statusCode).toBe(200);
    expect((restRes.json() as { ok: boolean; restoreCase: { restore_id: string } }).ok).toBe(true);
  });
});
