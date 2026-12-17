import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import { existsSync, readFileSync } from 'node:fs';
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
const SCHEMA = 'v72_catalog_routes_test';

describe.runIf(Boolean(url))('V7.2 418-route catalog parity & HTTP action handlers', () => {
  let admin!: Pool;
  let pool!: Pool;
  let tempDir!: string;
  let ctx!: TownServerContext;
  let app!: FastifyInstance;
  let bearer = '';

  beforeAll(async () => {
    tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'v72-routes-'));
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
      `INSERT INTO users (username, password_hash, role) VALUES ('v72owner', 'hash', 'OWNER') RETURNING user_id`,
    );
    bearer = 'test_tok_' + crypto.randomBytes(16).toString('hex');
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

  it('registers every single one of the 418 catalog.json CRUD and action routes in Fastify', () => {
    const catalog = JSON.parse(
      readFileSync(path.join(REPO_ROOT, 'apps', 'town-web-v72', 'src', 'catalog.json'), 'utf8'),
    ) as Record<string, { ops?: string; actions?: string[] }>;

    const parents: Record<string, string> = { blackboard: 'campaigns', releases: 'zones' };
    const specialBase: Record<string, string> = { sessions: 'auth/sessions', candidates: 'library/candidates' };
    const missing: string[] = [];

    for (const [k, def] of Object.entries(catalog)) {
      const base = parents[k] ? `/api/${parents[k]}/test-id/${k}` : `/api/${specialBase[k] || k}`;
      const ops = def.ops ?? '';
      const checks: Array<[string, string]> = [];
      if (ops.includes('L')) checks.push(['GET', base]);
      if (ops.includes('G')) checks.push(['GET', `${base}/test-id`]);
      if (ops.includes('C')) checks.push(['POST', base]);
      if (ops.includes('P')) checks.push(['PATCH', `${base}/test-id`]);
      if (ops.includes('D')) checks.push(['DELETE', `${base}/test-id`]);
      for (const a of def.actions ?? []) {
        checks.push(a.startsWith('+') ? ['POST', `${base}/${a.slice(1)}`] : ['POST', `${base}/test-id/${a}`]);
      }
      for (const [method, routeUrl] of checks) {
        if (!app.findRoute({ method: method as 'GET', url: routeUrl })) {
          missing.push(`${method} ${routeUrl}`);
        }
      }
    }
    expect(missing).toEqual([]);
  });

  it('executes authenticated CRUD & actions across the 5 new V7.2 route families', async () => {
    const auth = { authorization: `Bearer ${bearer}` };

    // 1. Prompts patch/preview/compare/publish/rollback
    const prList = await app.inject({ method: 'GET', url: '/api/v1/prompts', headers: auth });
    expect(prList.statusCode).toBe(200);
    const firstPrompt = (prList.json().prompts as Array<{ template_key: string; version?: number; version_num?: number }>)[0];
    const firstKey = firstPrompt?.template_key;
    const firstVer = firstPrompt?.version ?? firstPrompt?.version_num ?? 1;
    expect(firstKey).toBeTruthy();

    const patchRes = await app.inject({
      method: 'PATCH',
      url: `/api/v1/prompts/${firstKey}`,
      headers: { ...auth, 'if-match': `"v${firstVer}"` },
      payload: { text: 'Updated V7.2 prompt instructions' },
    });
    expect(patchRes.statusCode).toBe(200);

    const cmpRes = await app.inject({ method: 'POST', url: `/api/v1/prompts/${firstKey}/compare`, headers: auth });
    expect(cmpRes.statusCode).toBe(200);
    expect((cmpRes.json().revisions as unknown[]).length).toBeGreaterThanOrEqual(1);

    const rbRes = await app.inject({ method: 'POST', url: `/api/v1/prompts/${firstKey}/rollback`, headers: auth });
    expect(rbRes.statusCode).toBe(200);
    expect(rbRes.json().rolledBack).toBe(true);

    // 2. Agents duty/clone & Schedules preview
    const agentGet = await app.inject({ method: 'GET', url: '/api/v1/agents/mayor', headers: auth });
    expect(agentGet.statusCode).toBe(200);
    const schedPrev = await app.inject({
      method: 'POST',
      url: '/api/v1/schedules/preview',
      headers: auth,
      payload: { cronExpr: '0 * * * *' },
    });
    expect(schedPrev.statusCode).toBe(200);
    expect((schedPrev.json().nextRuns as unknown[]).length).toBe(3);

    // 3. Immutable archive correction
    const archEv = await pool.query<{ event_id: string }>(
      `INSERT INTO archive_events (event_category, source_id, summary_text, payload_json)
       VALUES ('TASK_APPROVED', 'mayor', 'original summary', '{}'::jsonb) RETURNING event_id::text`,
    );
    const corrRes = await app.inject({
      method: 'POST',
      url: '/api/v1/archives/correction',
      headers: auth,
      payload: { correctionOf: Number(archEv.rows[0]!.event_id), summary: 'corrected note' },
    });
    expect(corrRes.statusCode).toBe(201);
    expect(corrRes.json().event.correction_of).toBe(archEv.rows[0]!.event_id);

    // 4. Privacy & Change plan actions
    const privCreate = await app.inject({
      method: 'POST',
      url: '/api/v1/privacy',
      headers: auth,
      payload: { subjectRef: 'owner-test', action: 'EXPORT' },
    });
    expect(privCreate.statusCode).toBe(201);
    const privacyId = privCreate.json().privacyAction.privacy_id as string;
    const privGet = await app.inject({ method: 'GET', url: `/api/v1/privacy/${privacyId}`, headers: auth });
    expect(privGet.statusCode).toBe(200);

    const chCreate = await app.inject({
      method: 'POST',
      url: '/api/v1/changes',
      headers: auth,
      payload: { baseRev: 1, diff: { model: 'x' }, nodeIds: [] },
    });
    expect(chCreate.statusCode).toBe(201);
    const changeId = chCreate.json().plan.change_id as string;
    const chVal = await app.inject({ method: 'POST', url: `/api/v1/changes/${changeId}/validate`, headers: auth });
    expect(chVal.statusCode).toBe(200);
    expect(chVal.json().plan.state).toBe('VALIDATED');

    // 5. Invalid config invariant returns HTTP 400
    const cfgSnap = await ctx.configStore.getSnapshot();
    const badCfg = await app.inject({
      method: 'PATCH',
      url: '/api/v1/config',
      headers: { ...auth, 'if-match': `"v${cfgSnap.version}"` },
      payload: { updates: { 'edge.stale_sec': 500, 'edge.offline_sec': 100 } },
    });
    expect(badCfg.statusCode).toBe(400);
    expect(badCfg.json().error).toBe('INVALID_CONFIG');
  });
});
