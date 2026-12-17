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
const SCHEMA = 'v72_http_protocol_test';

describe.runIf(Boolean(url))('V7.2 §16.1 HTTP protocol & C17 live config hot-reload', () => {
  let admin!: Pool;
  let pool!: Pool;
  let tempDir!: string;
  let ctx!: TownServerContext;
  let app!: FastifyInstance;
  let bearer = '';

  beforeAll(async () => {
    tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'v72-http-'));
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
      `INSERT INTO users (username, password_hash, role) VALUES ('protoowner', 'hash', 'OWNER') RETURNING user_id`,
    );
    bearer = 'tok_' + crypto.randomBytes(16).toString('hex');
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

  it('persists Idempotency-Key in dedup_receipts, replays identical calls, and rejects 409 on payload mismatch', async () => {
    const key = 'idem-' + crypto.randomUUID();
    const first = await app.inject({
      method: 'POST',
      url: '/api/v1/privacy',
      headers: { authorization: `Bearer ${bearer}`, 'idempotency-key': key },
      payload: { subjectRef: 'agent:mayor', action: 'EXPORT', scope: { reason: 'audit' } },
    });
    expect(first.statusCode).toBe(201);
    const firstJson = first.json() as { privacyAction: { privacy_id: string } };

    const rec = await pool.query(`SELECT state FROM dedup_receipts WHERE business_key = $1`, [key]);
    expect(rec.rowCount).toBe(1);

    const replay = await app.inject({
      method: 'POST',
      url: '/api/v1/privacy',
      headers: { authorization: `Bearer ${bearer}`, 'idempotency-key': key },
      payload: { subjectRef: 'agent:mayor', action: 'EXPORT', scope: { reason: 'audit' } },
    });
    expect(replay.statusCode).toBe(201);
    expect(replay.headers['x-idempotent-replayed']).toBe('true');
    expect((replay.json() as { privacyAction: { privacy_id: string } }).privacyAction.privacy_id).toBe(firstJson.privacyAction.privacy_id);

    const conflict = await app.inject({
      method: 'POST',
      url: '/api/v1/privacy',
      headers: { authorization: `Bearer ${bearer}`, 'idempotency-key': key },
      payload: { subjectRef: 'agent:other', action: 'PURGE', scope: {} },
    });
    expect(conflict.statusCode).toBe(409);
  });

  it('enforces ETag on GET, 428 Precondition Required on /api/v1 versioned PATCH, and 409 on stale If-Match', async () => {
    const created = await app.inject({
      method: 'POST',
      url: '/api/v1/tasks',
      headers: { authorization: `Bearer ${bearer}` },
      payload: { title: 'Versioned Task', zoneId: 'zone.citadel', agentId: 'mayor', objective: 'test lock' },
    });
    expect(created.statusCode).toBe(201);
    const taskId = String((created.json() as { taskId?: string; task?: { task_id: string } }).taskId ?? (created.json() as { task: { task_id: string } }).task.task_id);

    const getRes = await app.inject({
      method: 'GET',
      url: `/api/v1/tasks/${taskId}`,
      headers: { authorization: `Bearer ${bearer}` },
    });
    expect(getRes.statusCode).toBe(200);
    expect(String(getRes.headers['etag'] ?? '')).toMatch(/^"v\d+"$/);

    const missingVer = await app.inject({
      method: 'PATCH',
      url: `/api/v1/tasks/${taskId}`,
      headers: { authorization: `Bearer ${bearer}` },
      payload: { title: 'No Version Header' },
    });
    expect(missingVer.statusCode).toBe(428);

    const staleVer = await app.inject({
      method: 'PATCH',
      url: `/api/v1/tasks/${taskId}`,
      headers: { authorization: `Bearer ${bearer}`, 'if-match': '"v999"' },
      payload: { title: 'Stale Version' },
    });
    expect(staleVer.statusCode).toBe(409);

    const okPatch = await app.inject({
      method: 'PATCH',
      url: `/api/v1/tasks/${taskId}`,
      headers: { authorization: `Bearer ${bearer}`, 'if-match': '"v1"' },
      payload: { title: 'Updated Title V2' },
    });
    expect(okPatch.statusCode).toBe(200);
  });

  it('C17 hot-reloads factory config immediately via PATCH /api/v1/config without server restart', async () => {
    const before = await ctx.runtimeConfig!.get('privacy.protocol_grace_hours');
    const snap = await ctx.configStore.getSnapshot();
    const patch = await app.inject({
      method: 'PATCH',
      url: '/api/v1/config',
      headers: { authorization: `Bearer ${bearer}`, 'if-match': `"v${snap.version}"` },
      payload: { changes: { 'privacy.protocol_grace_hours': 48 } },
    });
    expect(patch.statusCode).toBe(200);
    const after = await ctx.runtimeConfig!.get('privacy.protocol_grace_hours');
    expect(after).toBe(48);
    expect(after).not.toBe(before);
  });
});
