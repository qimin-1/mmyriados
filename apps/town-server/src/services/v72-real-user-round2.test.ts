import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import { existsSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createDbPool, runMigrations } from '@ai-town/kernel-core';
import { seedMunicipalTown } from '@ai-town/municipal-zones';
import { hashToken } from '@ai-town/vault-security';
import dotenv from 'dotenv';
import type { FastifyInstance } from 'fastify';
import type { Pool } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildTownApp } from '../app.js';
import { createTownServerContext, type TownServerContext } from '../context.js';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../..');
const localTestEnv = path.join(REPO_ROOT, '.env.test.local');
dotenv.config({ path: existsSync(localTestEnv) ? localTestEnv : path.join(REPO_ROOT, '.env') });

const url = process.env['TEST_DATABASE_URL'];
const MIGRATIONS_DIR = path.join(REPO_ROOT, 'packages', 'kernel-core', 'migrations');
const SCHEMA = 'v72_real_user_round2_test';

describe.runIf(Boolean(url))('V7.2 real-user round 2 regressions (upload, search, edits)', () => {
  let admin!: Pool;
  let pool!: Pool;
  let tempDir!: string;
  let ctx!: TownServerContext;
  let app!: FastifyInstance;
  let bearer = '';

  const auth = () => ({ authorization: `Bearer ${bearer}` });

  beforeAll(async () => {
    tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'v72-e2e-round2-'));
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
      `INSERT INTO users (username, password_hash, role) VALUES ('e2er2', 'hash', 'OWNER') RETURNING user_id`,
    );
    bearer = 'e2er2_' + crypto.randomBytes(16).toString('hex');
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

  it('searches tasks by q, pages with cursor, and accepts DIRECTIVE string expectedVersion', async () => {
    for (let i = 0; i < 55; i += 1) {
      await pool.query(
        `INSERT INTO tasks (target_zone_id, assigned_agent_id, title, objective_spec, priority, status)
         VALUES ('zone.citadel', 'mayor', $1, '{}'::jsonb, 100, 'QUEUED')`,
        [`filler-${i}`],
      );
    }
    const needle = await pool.query<{ task_id: string }>(
      `INSERT INTO tasks (target_zone_id, assigned_agent_id, title, objective_spec, priority, status)
       VALUES ('zone.citadel', 'mayor', 'Zebra Needle unique', '{}'::jsonb, 1, 'QUEUED') RETURNING task_id`,
    );
    const needleId = needle.rows[0]!.task_id;

    const page1 = await app.inject({ method: 'GET', url: '/api/v1/tasks', headers: auth() });
    expect(page1.statusCode).toBe(200);
    const p1 = page1.json() as { tasks: { task_id: string }[]; nextCursor?: string };
    expect(p1.tasks.length).toBe(50);
    expect(p1.nextCursor).toBe('50');
    expect(p1.tasks.some((t) => t.task_id === needleId)).toBe(false);

    const page2 = await app.inject({ method: 'GET', url: '/api/v1/tasks?cursor=50', headers: auth() });
    expect(page2.statusCode).toBe(200);
    expect((page2.json() as { tasks: { task_id: string }[] }).tasks.some((t) => t.task_id === needleId)).toBe(true);

    const searched = await app.inject({ method: 'GET', url: '/api/v1/tasks?q=Zebra%20Needle', headers: auth() });
    expect(searched.statusCode).toBe(200);
    const found = (searched.json() as { tasks: { task_id: string }[] }).tasks.map((t) => t.task_id);
    expect(found).toContain(needleId);

    const dir = await app.inject({
      method: 'POST',
      url: '/api/v1/agents/mayor/messages',
      headers: auth(),
      payload: {
        chatMode: 'DIRECTIVE',
        content: '先核对结果再继续',
        taskId: needleId,
        expectedVersion: '1',
      },
    });
    expect(dir.statusCode).toBe(200);
    const dj = dir.json() as { mode: string; state: string; taskId?: string; replyMessage?: unknown };
    expect(dj.mode).toBe('DIRECTIVE');
    expect(dj.state).toBe('QUEUED');
    expect(dj.taskId).toBe(needleId);
    expect(dj.replyMessage).toBeTruthy();
  });

  it('applies console camelCase edits to agents, channels, docs, permissions and privacy', async () => {
    const ap = await app.inject({
      method: 'PATCH',
      url: '/api/v1/agents/mayor',
      headers: { ...auth(), 'if-match': '"1"' },
      payload: { displayName: 'Mayor Patched', zoneId: 'zone.library', role: 'MAYOR' },
    });
    expect(ap.statusCode).toBe(200);
    const ag = (ap.json() as { agent: Record<string, unknown> }).agent;
    expect(ag['display_name']).toBe('Mayor Patched');
    expect(ag['home_zone_id']).toBe('zone.library');

    const pr = await app.inject({
      method: 'POST',
      url: '/api/v1/permissions/request',
      headers: auth(),
      payload: { subjectRef: 'agent:worker-2', resource: 'tasks', action: 'read', validTo: '2026-12-31T00:00:00.000Z' },
    });
    expect(pr.statusCode).toBe(201);
    const perm = (pr.json() as { permission: Record<string, unknown> }).permission;
    expect(perm['principal']).toBe('agent:worker-2');
    expect(perm['actions']).toEqual(['read']);
    expect(perm['expires_at']).toBeTruthy();

    const ch = await app.inject({
      method: 'POST',
      url: '/api/v1/channels',
      headers: auth(),
      payload: { name: 'E2E channel', kind: 'IM', secretRef: 'e2e-secret', quiet: 'true', priority: 5 },
    });
    expect(ch.statusCode).toBe(201);
    const channel = (ch.json() as { channel: Record<string, unknown> }).channel;
    expect(channel['alias_ref']).toBe('E2E channel');
    expect(channel['owner_binding']).toBe('e2e-secret');
    expect(channel['quiet']).toEqual({ enabled: true });
    const chPatch = await app.inject({
      method: 'PATCH',
      url: `/api/v1/channels/${String(channel['channel_id'])}`,
      headers: auth(),
      payload: { name: 'Renamed channel', priority: 2 },
    });
    expect(chPatch.statusCode).toBe(200);
    expect((chPatch.json() as { channel: Record<string, unknown> }).channel['alias_ref']).toBe('Renamed channel');

    const doc = await app.inject({
      method: 'POST',
      url: '/api/v1/library/docs',
      headers: auth(),
      payload: { title: 'Console doc', sourceRef: 'depot-uri-or-note', tags: ['e2e'], scope: 'GENERAL' },
    });
    expect(doc.statusCode).toBe(201);
    const d = (doc.json() as { doc: Record<string, unknown> }).doc;
    expect(d['title']).toBe('Console doc');
    expect(JSON.stringify(d['parts'])).toContain('depot-uri-or-note');
    expect((d['access'] as Record<string, unknown>)['scope']).toBe('GENERAL');

    const pv = await app.inject({
      method: 'POST',
      url: '/api/v1/privacy',
      headers: auth(),
      payload: { subjectRef: 'owner', scope: 'all', kind: 'EXPORT' },
    });
    expect(pv.statusCode).toBe(201);
    const pa = (pv.json() as { privacyAction: Record<string, unknown> }).privacyAction;
    expect(pa['action']).toBe('EXPORT');
    expect(pa['scope']).toEqual({ note: 'all' });
  });

  it('persists the console misfire policy on schedule create', async () => {
    const created = await app.inject({
      method: 'POST',
      url: '/api/v1/schedules',
      headers: auth(),
      payload: {
        title: 'E2E misfire skip',
        kind: 'USER_CUSTOM',
        zoneId: 'zone.citadel',
        targetRef: 'agent:mayor',
        mode: 'CRON',
        expression: '0 8 * * *',
        misfire: 'SKIP',
        tokenLimit: 12000,
      },
    });
    expect(created.statusCode).toBe(201);
    const schedule = (created.json() as { schedule: { scheduleId: string; misfire?: string } }).schedule;
    expect(schedule.misfire).toBe('SKIP');
    const row = await pool.query<{ misfire: string }>(
      `SELECT misfire FROM agent_schedules WHERE schedule_id = $1`,
      [schedule.scheduleId],
    );
    expect(row.rows[0]?.misfire).toBe('SKIP');

    const fallback = await app.inject({
      method: 'POST',
      url: '/api/v1/schedules',
      headers: auth(),
      payload: {
        title: 'E2E misfire default',
        kind: 'USER_CUSTOM',
        zoneId: 'zone.citadel',
        targetRef: 'agent:mayor',
        mode: 'CRON',
        expression: '0 9 * * *',
      },
    });
    expect(fallback.statusCode).toBe(201);
    const fb = (fallback.json() as { schedule: { scheduleId: string; misfire?: string } }).schedule;
    expect(fb.misfire).toBe('RUN_LATEST');
  });

  it('completes the V7.2 chunked depot upload and lists the artifact', async () => {
    const content = Buffer.from('hello depot upload\n');
    const sha = crypto.createHash('sha256').update(content).digest('hex');
    const create = await app.inject({
      method: 'POST',
      url: '/api/v1/depot/uploads',
      headers: auth(),
      payload: {
        fileName: 'v72-upload.txt',
        mimeType: 'text/plain',
        expectedBytes: content.length,
        expectedSha256: sha,
        purpose: 'ATTACHMENT',
      },
    });
    expect(create.statusCode).toBe(201);
    const up = (create.json() as { upload: { upload_id: string; part_bytes: number } }).upload;
    expect(up.upload_id).toBeTruthy();
    const put = await app.inject({
      method: 'PUT',
      url: `/api/v1/depot/uploads/${up.upload_id}/parts/1`,
      headers: { ...auth(), 'content-type': 'application/octet-stream' },
      payload: content,
    });
    expect(put.statusCode).toBe(200);
    const complete = await app.inject({
      method: 'POST',
      url: `/api/v1/depot/uploads/${up.upload_id}/complete`,
      headers: auth(),
      payload: {},
    });
    expect(complete.statusCode).toBe(200);
    const cj = complete.json() as { upload: { state: string }; artifactUri: string };
    expect(cj.upload.state).toBe('COMPLETED');
    expect(cj.artifactUri).toContain(sha);
    const depot = await app.inject({ method: 'GET', url: '/api/v1/depot', headers: auth() });
    expect(depot.statusCode).toBe(200);
    expect(JSON.stringify(depot.json())).toContain('v72-upload.txt');
  });
});
