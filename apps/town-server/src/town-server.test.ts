import { existsSync } from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createDbPool, runMigrations } from '@ai-town/kernel-core';
import { MockUpstreamLLMServer } from '../../../packages/model-router/dist/__fixtures__/mock-llm-server.js';
import { seedMunicipalTown } from '@ai-town/municipal-zones';
import { VaultCipher } from '@ai-town/vault-security';
import dotenv from 'dotenv';
import type { FastifyInstance } from 'fastify';
import { Pool } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildTownApp } from './app.js';
import { createTownServerContext, type TownServerContext } from './context.js';
import { restoreTownBackup } from './services/backup-service.js';

/*
 * Test environment, in order: `.env.test.local` (gitignored, machine-specific),
 * then `.env`. The integration test refuses to run without `TEST_DATABASE_URL`,
 * so a machine that only has production credentials fails loudly instead of
 * writing the town's real data.
 */
const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const LOCAL_TEST_ENV = path.join(REPO_ROOT, '.env.test.local');
dotenv.config({ path: existsSync(LOCAL_TEST_ENV) ? LOCAL_TEST_ENV : path.join(REPO_ROOT, '.env') });

const TEST_SCHEMA = 'subagent5_server_test';
const MIGRATIONS_DIR = path.join(REPO_ROOT, 'packages', 'kernel-core', 'migrations');

let adminPool: Pool;
let testPool: Pool;
let tempDir: string;
let ctx: TownServerContext;
let app: FastifyInstance;
let mockLlm: MockUpstreamLLMServer;
let sessionCookieHeader = '';
let sessionBearer = '';

function createSchemaBoundPool(connStr: string, schema: string): Pool {
  const pool = createDbPool(connStr, { max: 10 });
  const origConnect = pool.connect.bind(pool);

  (pool as unknown as { query: Pool['query'] }).query = (async (
    textOrConfig: unknown,
    values?: unknown[],
  ) => {
    const client = await origConnect();
    try {
      await client.query(`SET search_path TO ${schema}, public`);
      if (values !== undefined) {
        return await client.query(textOrConfig as string, values);
      }
      return await client.query(textOrConfig as never);
    } finally {
      client.release();
    }
  }) as Pool['query'];

  (pool as unknown as { connect: Pool['connect'] }).connect = (async () => {
    const client = await origConnect();
    await client.query(`SET search_path TO ${schema}, public`);
    return client;
  }) as Pool['connect'];

  return pool;
}

beforeAll(async () => {
  const testDbUrl = process.env['TEST_DATABASE_URL'];
  if (!testDbUrl) {
    throw new Error('TEST_DATABASE_URL must be set for town-server tests');
  }

  tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'town-server-test-'));
  adminPool = createDbPool(testDbUrl, { max: 2 });
  await adminPool.query(`DROP SCHEMA IF EXISTS ${TEST_SCHEMA} CASCADE`);
  await adminPool.query(`CREATE SCHEMA ${TEST_SCHEMA}`);

  testPool = createSchemaBoundPool(testDbUrl, TEST_SCHEMA);
  await runMigrations(testPool, MIGRATIONS_DIR);

  mockLlm = new MockUpstreamLLMServer();
  await mockLlm.start();
  mockLlm.setAvailableModels([
    { id: 'mock-chat-model', owned_by: 'mock' },
    { id: 'mock-reasoner', owned_by: 'mock' },
  ]);

  ctx = await createTownServerContext({
    pool: testPool,
    dataDir: tempDir,
    masterKey: '1111111111111111111111111111111111111111111111111111111111111111',
    // Secrets no longer have source-level fallbacks: a missing key must abort
    // startup, so the test injects all three like a real deployment does.
    hmacSecret: '3333333333333333333333333333333333333333333333333333333333333333',
    sessionSecret: '4444444444444444444444444444444444444444444444444444444444444444',
    sleepFn: async () => {},
    startInternalProxy: false,
  });

  await seedMunicipalTown(testPool, ctx.configStore);
  app = await buildTownApp(ctx, { serveStatic: false, logger: false });
  await app.ready();
});

afterAll(async () => {
  if (app) {
    await app.close();
  }
  if (mockLlm) {
    await mockLlm.stop();
  }
  if (testPool) {
    await testPool.end();
  }
  if (adminPool) {
    await adminPool.query(`DROP SCHEMA IF EXISTS ${TEST_SCHEMA} CASCADE`);
    await adminPool.end();
  }
  if (tempDir) {
    await fs.rm(tempDir, { recursive: true, force: true });
  }
});

describe('Health, Auth Setup & Login, Host Doctor', () => {
  it('allows unauthenticated /api/health and blocks protected routes until setup/login', async () => {
    const healthRes = await app.inject({ method: 'GET', url: '/api/health' });
    expect(healthRes.statusCode).toBe(200);
    expect(healthRes.json().ok).toBe(true);

    const unauthZones = await app.inject({ method: 'GET', url: '/api/zones' });
    expect(unauthZones.statusCode).toBe(401);

    const setupRes = await app.inject({
      method: 'POST',
      url: '/api/auth/setup',
      payload: { username: 'town-owner', password: 'strong-pass-123' },
    });
    expect(setupRes.statusCode).toBe(201);
    const setupBody = setupRes.json();
    expect(setupBody.ok).toBe(true);
    expect(setupBody.token).toBeTruthy();

    // Second setup must be rejected
    const secondSetup = await app.inject({
      method: 'POST',
      url: '/api/auth/setup',
      payload: { username: 'other', password: 'strong-pass-123' },
    });
    expect(secondSetup.statusCode).toBe(409);

    // Wrong password rejected
    const badLogin = await app.inject({
      method: 'POST',
      url: '/api/auth/login',
      payload: { username: 'town-owner', password: 'wrong-password' },
    });
    expect(badLogin.statusCode).toBe(401);

    // Valid login sets HttpOnly cookie
    const loginRes = await app.inject({
      method: 'POST',
      url: '/api/auth/login',
      payload: { username: 'town-owner', password: 'strong-pass-123' },
    });
    expect(loginRes.statusCode).toBe(200);
    const setCookie = loginRes.headers['set-cookie'];
    const cookieStr = Array.isArray(setCookie) ? setCookie[0]! : String(setCookie ?? '');
    expect(cookieStr).toContain('town_session=');
    expect(cookieStr).toContain('HttpOnly');

    sessionCookieHeader = cookieStr.split(';')[0]!;
    sessionBearer = loginRes.json().token;

    const doctorRes = await app.inject({
      method: 'GET',
      url: '/api/bootstrap/host-doctor',
      headers: { cookie: sessionCookieHeader },
    });
    expect(doctorRes.statusCode).toBe(200);
    const doctorBody = doctorRes.json();
    expect(doctorBody.checks).toHaveProperty('git');
    expect(doctorBody.checks).toHaveProperty('uv');
    expect(doctorBody.checks).toHaveProperty('python3');
    expect(doctorBody.checks).toHaveProperty('bwrap');
    expect(doctorBody.checks).toHaveProperty('pg_dump');
    expect(doctorBody.checks.git.available).toBe(true);
    expect(doctorBody.checks.python3.available).toBe(true);
    expect(doctorBody.checks.pg_dump.available).toBe(true);
  });
});

describe('Vault zero-plaintext leak & Endpoint + Mock LLM fetch-models', () => {
  it('never leaks plaintext secrets and fetches models from MockUpstreamLLMServer', async () => {
    const secretValue = 'sk-super-secret-mock-token-998877';

    const putSecret = await app.inject({
      method: 'POST',
      url: '/api/vault/secrets',
      headers: { authorization: `Bearer ${sessionBearer}` },
      payload: {
        secretAlias: 'VAULT:MOCK_API_KEY',
        displayName: 'Mock Upstream Key',
        secretCategory: 'LLM_API_KEY',
        allowedZoneIds: ['zone.vault'],
        plaintextValue: secretValue,
      },
    });
    expect(putSecret.statusCode).toBe(201);
    expect(putSecret.body).not.toContain(secretValue);

    const listSecrets = await app.inject({
      method: 'GET',
      url: '/api/vault/secrets',
      headers: { cookie: sessionCookieHeader },
    });
    expect(listSecrets.statusCode).toBe(200);
    expect(listSecrets.body).not.toContain(secretValue);
    const listBody = listSecrets.json();
    expect(listBody.secrets[0].secretAlias).toBe('VAULT:MOCK_API_KEY');
    expect(listBody.secrets[0].configuredInVault).toBe(true);

    const epRes = await app.inject({
      method: 'POST',
      url: '/api/endpoints',
      headers: { cookie: sessionCookieHeader },
      payload: {
        endpoint_id: 'ep_mock',
        display_name: 'Mock OpenAI Compat',
        protocol_type: 'OPENAI_COMPAT',
        base_url: mockLlm.baseUrl,
        api_key_vault_ref: 'VAULT:MOCK_API_KEY',
        stagger_jitter_ms: 0,
      },
    });
    expect(epRes.statusCode).toBe(201);

    const fetchRes = await app.inject({
      method: 'POST',
      url: '/api/endpoints/ep_mock/fetch-models',
      headers: { cookie: sessionCookieHeader },
    });
    expect(fetchRes.statusCode).toBe(200);
    const fetchedModels = fetchRes.json().models as Array<{ id: string }>;
    expect(fetchedModels.map((m) => m.id)).toEqual(['mock-chat-model', 'mock-reasoner']);

    const modelRes = await app.inject({
      method: 'POST',
      url: '/api/models',
      headers: { cookie: sessionCookieHeader },
      payload: {
        model_id: 'ep_mock:mock-chat-model',
        endpoint_id: 'ep_mock',
        model_name: 'mock-chat-model',
        routing_tags: ['tier:mayor', 'tier:workhorse'],
      },
    });
    expect(modelRes.statusCode).toBe(201);

    // Mock echoes secret -> verify SecretScrubber redacts it in test-chat & cyberpulse
    mockLlm.setModelBehavior('mock-chat-model', {
      responseText: `Echoing key ${secretValue} safely`,
    });
    const testChatRes = await app.inject({
      method: 'POST',
      url: '/api/models/ep_mock:mock-chat-model/test-chat',
      headers: { cookie: sessionCookieHeader },
      payload: { prompt: 'hello' },
    });
    expect(testChatRes.statusCode).toBe(200);
    expect(testChatRes.body).not.toContain(secretValue);
    expect(testChatRes.json().message.content).toContain('***');
  });
});

describe('SIDEBAND vs DIRECTIVE chat & cursor pagination', () => {
  it('paginates latest 15 + before_seq and enforces SIDEBAND read-only vs DIRECTIVE checkpoint mutation', async () => {
    // Create an active task + checkpoint for worker-1
    const taskInsert = await testPool.query<{ task_id: string }>(
      `INSERT INTO tasks (target_zone_id, assigned_agent_id, title, objective_spec, status)
       VALUES ('zone.citadel', 'worker-1', 'Test Active Task', '{}'::jsonb, 'RUNNING')
       RETURNING task_id`,
    );
    const taskId = taskInsert.rows[0]!.task_id;
    await testPool.query(
      `UPDATE agents SET active_task_id = $1, lifecycle_state = 'ACTIVE_STEP' WHERE agent_id = 'worker-1'`,
      [taskId],
    );
    await testPool.query(
      `INSERT INTO task_checkpoints (task_id, step_seq, last_step_idempotency, pending_user_directives)
       VALUES ($1, 3, '00000000-0000-4000-8000-000000000001', '[]'::jsonb)`,
      [taskId],
    );

    // Seed 22 chat messages for worker-1
    for (let i = 1; i <= 22; i++) {
      await testPool.query(
        `INSERT INTO agent_chat_messages (agent_id, sender_type, chat_mode, content)
         VALUES ('worker-1', 'USER', 'SIDEBAND', $1)`,
        [`msg-${i}`],
      );
    }

    const page1Res = await app.inject({
      method: 'GET',
      url: '/api/agents/worker-1/messages?limit=15',
      headers: { cookie: sessionCookieHeader },
    });
    expect(page1Res.statusCode).toBe(200);
    const page1 = page1Res.json();
    expect(page1.messages).toHaveLength(15);
    expect(page1.hasMore).toBe(true);
    expect(page1.messages[0].content).toBe('msg-8');
    expect(page1.messages[14].content).toBe('msg-22');

    const page2Res = await app.inject({
      method: 'GET',
      url: `/api/agents/worker-1/messages?limit=15&before_seq=${page1.nextBeforeSeq}`,
      headers: { cookie: sessionCookieHeader },
    });
    expect(page2Res.statusCode).toBe(200);
    const page2 = page2Res.json();
    expect(page2.messages).toHaveLength(7);
    expect(page2.hasMore).toBe(false);
    expect(page2.messages[0].content).toBe('msg-1');
    expect(page2.messages[6].content).toBe('msg-7');

    // SIDEBAND must NOT mutate task_checkpoints
    mockLlm.setModelBehavior('mock-chat-model', {
      responseText: 'SIDEBAND status: step 3 running smoothly.',
    });
    const sidebandRes = await app.inject({
      method: 'POST',
      url: '/api/agents/worker-1/messages',
      headers: { cookie: sessionCookieHeader },
      payload: { mode: 'SIDEBAND', content: 'What step are you on?' },
    });
    expect(sidebandRes.statusCode).toBe(200);
    expect(sidebandRes.json().mode).toBe('SIDEBAND');
    expect(sidebandRes.json().snapshot.stepSeq).toBe(3);

    const cpAfterSideband = await testPool.query<{
      step_seq: number;
      pending_user_directives: unknown[];
    }>(`SELECT step_seq, pending_user_directives FROM task_checkpoints WHERE task_id = $1`, [taskId]);
    expect(cpAfterSideband.rows[0]!.step_seq).toBe(3);
    expect(cpAfterSideband.rows[0]!.pending_user_directives).toEqual([]);

    // DIRECTIVE MUST append to task_checkpoints.pending_user_directives and queue wakeup
    const directiveRes = await app.inject({
      method: 'POST',
      url: '/api/agents/worker-1/messages',
      headers: { cookie: sessionCookieHeader },
      payload: { mode: 'DIRECTIVE', content: 'Switch output format to CSV' },
    });
    expect(directiveRes.statusCode).toBe(200);
    expect(directiveRes.json().mode).toBe('DIRECTIVE');
    expect(directiveRes.json().queuedWakeup).toBe(true);

    const cpAfterDirective = await testPool.query<{ pending_user_directives: Array<{ text: string }> }>(
      `SELECT pending_user_directives FROM task_checkpoints WHERE task_id = $1`,
      [taskId],
    );
    expect(cpAfterDirective.rows[0]!.pending_user_directives).toHaveLength(1);
    expect(cpAfterDirective.rows[0]!.pending_user_directives[0]!.text).toBe(
      'Switch output format to CSV',
    );

    const eqRes = await testPool.query(
      `SELECT event_type, target_agent_id, priority FROM event_queue
       WHERE event_type = 'USER_DIRECTIVE' AND target_agent_id = 'worker-1'`,
    );
    expect(eqRes.rowCount).toBeGreaterThanOrEqual(1);
    expect(eqRes.rows[0]!['priority']).toBe(100);
  });
});

describe('Zone delete approval gate, cyberpulse 4KB cap & Backup export/restore', () => {
  it('routes permanent zone delete through approval_requests and enforces backup passphrase & runtime exclusion', async () => {
    const delZoneRes = await app.inject({
      method: 'DELETE',
      url: '/api/zones/zone.depot',
      headers: { cookie: sessionCookieHeader },
    });
    expect(delZoneRes.statusCode).toBe(202);
    expect(delZoneRes.json().pendingApproval).toBe(true);
    expect(delZoneRes.json().riskCategory).toBe('DELETE_OP');

    // Zone must still exist until approved
    const zCheck = await testPool.query(`SELECT zone_id FROM zones WHERE zone_id = 'zone.depot'`);
    expect(zCheck.rowCount).toBe(1);

    // Cyberpulse 4KB frame cap + scrubbing
    for (let i = 0; i < 40; i++) {
      ctx.wsHub.pushCyberPulse({
        kind: 'MATRIX',
        data: {
          lane: 'CODE_FLOW',
          level: 'INFO',
          text: `Line ${i}: sk-super-secret-mock-token-998877 ${'x'.repeat(160)}`,
        },
      });
    }
    /*
     * The flusher is per-connection now: it takes the connection it serves and unicasts to it.
     * This case is about the 4KB cap and the scrubbing, so a stub connection is enough.
     */
    const probe = {
      socket: { readyState: 1, send: () => undefined },
      clientKind: 'web3d' as const,
      pulseMs: 150,
      timer: null,
      cursor: 0,
    };
    const frame = ctx.wsHub.flushCyberPulse('web3d', probe as never);
    expect(frame).not.toBeNull();
    const serializedFrame = JSON.stringify(frame);
    expect(Buffer.byteLength(serializedFrame, 'utf8')).toBeLessThanOrEqual(4096);
    expect(serializedFrame).not.toContain('sk-super-secret-mock-token-998877');

    // Backup export requires transferPassphrase
    const missingPassRes = await app.inject({
      method: 'POST',
      url: '/api/backup/export',
      headers: { cookie: sessionCookieHeader },
      payload: {},
    });
    expect(missingPassRes.statusCode).toBe(400);

    // Populate dummy zone manifest + excluded runtime/workspaces files
    await fs.mkdir(path.join(tempDir, 'zones', 'zone.foundry', 'runtime'), { recursive: true });
    await fs.writeFile(
      path.join(tempDir, 'zones', 'zone.foundry', 'zone.manifest.json'),
      '{"zone_id":"zone.foundry"}',
    );
    await fs.writeFile(
      path.join(tempDir, 'zones', 'zone.foundry', 'runtime', 'heavy-venv.bin'),
      'SHOULD_BE_EXCLUDED',
    );
    await fs.writeFile(
      path.join(tempDir, 'zones-workspaces', 'scratch.bin'),
      'SHOULD_BE_EXCLUDED',
    );

    const exportRes = await app.inject({
      method: 'POST',
      url: '/api/backup/export',
      headers: { cookie: sessionCookieHeader },
      payload: { transferPassphrase: 'migrate-secret-pass-2026' },
    });
    expect(exportRes.statusCode).toBe(200);
    const exported = exportRes.json();
    expect(exported.ok).toBe(true);
    expect(exported.transferVaultIncluded).toBe(true);
    expect(exported.entries.some((e: string) => e.includes('vault.transfer.enc'))).toBe(true);
    expect(exported.entries.some((e: string) => e.includes('zone.manifest.json'))).toBe(true);
    expect(exported.entries.some((e: string) => e.includes('runtime'))).toBe(false);
    expect(exported.entries.some((e: string) => e.includes('zones-workspaces'))).toBe(false);

    // Simulate restoring onto a new host with a brand new TOWN_MASTER_KEY
    const newHostDir = await fs.mkdtemp(path.join(os.tmpdir(), 'town-new-host-'));
    try {
      const newMasterKey = '2222222222222222222222222222222222222222222222222222222222222222';
      const newCipher = new VaultCipher({
        vaultFilePath: path.join(newHostDir, 'vault.enc'),
        masterKey: newMasterKey,
      });
      const fakeNewCtx = {
        ...ctx,
        dataDir: newHostDir,
        masterKey: newMasterKey,
        vaultCipher: newCipher,
      };
      /*
       * Restore into a throwaway database.
       *
       * A dump carries fully-qualified `public.*` DDL, so it needs a database whose
       * own `public` is empty — another schema in the same database collides with the
       * source. Creating the database needs CREATEDB, which the app role does not
       * have, so this goes through the local postgres superuser when the test runs on
       * that host, and reports a skip when it does not.
       */
      const testDbUrl = process.env['TEST_DATABASE_URL'] ?? '';
      // The replay connects as this role, so the new database must belong to it.
      const appRole = /^[^:]+:\/\/([^:@]+)[:@]/.exec(testDbUrl)?.[1] ?? 'ai_town';
      const scratchDb = `restore_probe_${String(Date.now())}`;
      let scratchReady = false;
      if (testDbUrl.length > 0) {
        const { execFileSync } = await import('node:child_process');
        try {
          execFileSync(
            'sudo',
            [
              '-n', '-u', 'postgres', 'psql', '--no-psqlrc', '-c',
              `CREATE DATABASE "${scratchDb}" OWNER ${appRole}`,
            ],
            { timeout: 20_000, stdio: 'pipe' },
          );
          execFileSync(
            'sudo',
            [
              '-n', '-u', 'postgres', 'psql', '--no-psqlrc', '-d', scratchDb,
              '-c', 'CREATE EXTENSION IF NOT EXISTS vector; CREATE EXTENSION IF NOT EXISTS pg_trgm; CREATE EXTENSION IF NOT EXISTS "uuid-ossp"',
            ],
            { timeout: 20_000, stdio: 'pipe' },
          );
          scratchReady = true;
        } catch (err) {
          console.warn(
            '[test] could not create the restore database, database stage will be skipped: ' +
              (err instanceof Error ? err.message.slice(0, 200) : 'unknown'),
          );
        }
      }
      // Swap only the database name; credentials, host and port stay the same.
      const restoreUrl = scratchReady
        ? testDbUrl.replace(/\/[^/?]+(\?|$)/, `/${scratchDb}$1`)
        : testDbUrl;
      const restored = await restoreTownBackup(fakeNewCtx, {
        transferPassphrase: 'migrate-secret-pass-2026',
        bundleBase64: exported.bundleBase64,
        ...(scratchReady ? { dbConnectionString: restoreUrl } : {}),
      });
      // The vault stage must always land, and a prepared target must restore fully.
      expect(restored.restoredAliases).toBeGreaterThanOrEqual(1);
      if (scratchReady) {
        expect(restored.pgRestore, restored.pgRestoreDetail).toBe('RESTORED');
        expect(restored.ok).toBe(true);
      } else {
        // Reported, not hidden: this host could not prepare a clean target.
        expect(restored.pgRestore).toBe('SKIPPED_NO_CONNECTION');
      }
      expect(newCipher.getSecret('VAULT:MOCK_API_KEY')).toBe('sk-super-secret-mock-token-998877');
      if (scratchReady) {
        const { execFileSync } = await import('node:child_process');
        try {
          execFileSync(
            'sudo',
            ['-n', '-u', 'postgres', 'psql', '--no-psqlrc', '-c', `DROP DATABASE IF EXISTS "${scratchDb}"`],
            { timeout: 20_000, stdio: 'pipe' },
          );
        } catch {
          // Best effort; the database name is unique per run.
        }
      }
    } finally {
      await fs.rm(newHostDir, { recursive: true, force: true });
    }
  });
});

describe('Session administration', () => {
  it('lists sessions without leaking token hashes and revokes only what it is told to', async () => {
    const listRes = await app.inject({
      method: 'GET',
      url: '/api/sessions',
      headers: { cookie: sessionCookieHeader },
    });
    expect(listRes.statusCode).toBe(200);
    const listBody = listRes.json() as {
      sessions: Array<Record<string, unknown>>;
      counts: { active: number; ended: number; total: number };
    };
    expect(Array.isArray(listBody.sessions)).toBe(true);
    expect(listBody.sessions.length).toBeGreaterThanOrEqual(1);
    expect(listBody.counts.active).toBeGreaterThanOrEqual(1);

    // The credential itself must never travel to the console.
    for (const entry of listBody.sessions) {
      expect(entry).not.toHaveProperty('token_hash');
      expect(entry).not.toHaveProperty('tokenHash');
      expect(JSON.stringify(entry)).not.toContain('token_hash');
    }
    // Exactly one row is the caller's own session.
    expect(listBody.sessions.filter((entry) => entry['current'] === true).length).toBe(1);

    // A second login gives something to revoke that is not the caller's session.
    const secondLogin = await app.inject({
      method: 'POST',
      url: '/api/auth/login',
      payload: { username: 'town-owner', password: 'strong-pass-123' },
    });
    expect(secondLogin.statusCode).toBe(200);
    const secondToken = secondLogin.json().token as string;

    const afterSecond = await app.inject({
      method: 'GET',
      url: '/api/sessions',
      headers: { cookie: sessionCookieHeader },
    });
    const activeBefore = (afterSecond.json() as { counts: { active: number } }).counts.active;
    expect(activeBefore).toBeGreaterThanOrEqual(2);

    const revokeOthers = await app.inject({
      method: 'POST',
      url: '/api/sessions/revoke-others',
      headers: { cookie: sessionCookieHeader },
    });
    expect(revokeOthers.statusCode).toBe(200);
    expect((revokeOthers.json() as { revokedCount: number }).revokedCount).toBeGreaterThanOrEqual(1);

    // The revoked bearer stops authenticating; the caller keeps working.
    const staleRes = await app.inject({
      method: 'GET',
      url: '/api/zones',
      headers: { authorization: `Bearer ${secondToken}` },
    });
    expect(staleRes.statusCode).toBe(401);

    const stillRes = await app.inject({
      method: 'GET',
      url: '/api/zones',
      headers: { cookie: sessionCookieHeader },
    });
    expect(stillRes.statusCode).toBe(200);
  });

  it('prunes only ended sessions and never a live one', async () => {
    const before = await app.inject({
      method: 'GET',
      url: '/api/sessions',
      headers: { cookie: sessionCookieHeader },
    });
    const beforeCounts = (before.json() as { counts: { active: number; ended: number } }).counts;

    const prune = await app.inject({
      method: 'POST',
      url: '/api/sessions/prune',
      headers: { cookie: sessionCookieHeader },
    });
    expect(prune.statusCode).toBe(200);
    const deleted = (prune.json() as { deletedCount: number }).deletedCount;
    expect(deleted).toBeGreaterThanOrEqual(beforeCounts.ended);

    const after = await app.inject({
      method: 'GET',
      url: '/api/sessions',
      headers: { cookie: sessionCookieHeader },
    });
    const afterCounts = (after.json() as { counts: { active: number; ended: number } }).counts;
    expect(afterCounts.ended).toBe(0);
    // Pruning must not log the owner out.
    expect(afterCounts.active).toBe(beforeCounts.active);
  });
});
