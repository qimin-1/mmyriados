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
const SCHEMA = 'v72_real_user_fixes_test';

describe.runIf(Boolean(url))('V7.2 Real-user browser E2E bug regressions', () => {
  let admin!: Pool;
  let pool!: Pool;
  let tempDir!: string;
  let ctx!: TownServerContext;
  let app!: FastifyInstance;
  let bearer = '';

  const auth = () => ({ authorization: `Bearer ${bearer}` });

  beforeAll(async () => {
    tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'v72-e2e-fix-'));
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
      `INSERT INTO users (username, password_hash, role) VALUES ('e2efix', 'hash', 'OWNER') RETURNING user_id`,
    );
    bearer = 'e2efix_' + crypto.randomBytes(16).toString('hex');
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

  it('fixes changes/:id 500, archives/search 404, config/preview 400, prompts & foundry aliases', async () => {
    const chCreate = await app.inject({
      method: 'POST',
      url: '/api/v1/changes',
      headers: auth(),
      payload: { subjectRef: 'config', changes: { k: 1 }, scope: 'global', reason: 'r1' },
    });
    expect(chCreate.statusCode).toBe(201);
    const chJson = chCreate.json() as { changeId?: string; plan?: { change_id?: string }; change?: { change_id?: string } };
    const chId = chJson.changeId ?? chJson.plan?.change_id ?? chJson.change?.change_id;
    expect(chId).toBeTruthy();

    const chGet = await app.inject({ method: 'GET', url: `/api/v1/changes/${chId}`, headers: auth() });
    expect(chGet.statusCode).toBe(200);
    expect(Array.isArray((chGet.json() as { steps?: unknown[] }).steps)).toBe(true);

    const archSearch = await app.inject({ method: 'GET', url: '/api/v1/archives/search?q=E2E', headers: auth() });
    expect(archSearch.statusCode).toBe(200);
    expect((archSearch.json() as { query: string }).query).toBe('E2E');

    const cfgPrev = await app.inject({
      method: 'POST',
      url: '/api/v1/config/preview',
      headers: auth(),
      payload: { key: 'auth.ws_ticket_sec', value: 45 },
    });
    expect(cfgPrev.statusCode).toBe(200);

    const prPatch = await app.inject({
      method: 'PATCH',
      url: '/api/v1/prompts/role%3AMAYOR',
      headers: { ...auth(), 'if-match': '"1"' },
      payload: { content: 'Updated Mayor prompt via UI alias' },
    });
    expect(prPatch.statusCode).toBe(200);

    const wishRes = await app.inject({
      method: 'POST',
      url: '/api/v1/foundry/wish',
      headers: auth(),
      payload: { wish: 'Build an automated telemetry zone' },
    });
    expect(wishRes.statusCode).toBe(202);
  });

  it('fixes campaign+blackboard UI contracts, schedule PATCH, concierge UPCOMING, and sensor rules', async () => {
    const cmpCreate = await app.inject({
      method: 'POST',
      url: '/api/v1/campaigns',
      headers: auth(),
      payload: {
        title: 'UI Campaign',
        rawGoal: 'Monitor zone status daily',
        ownerAgentId: 'mayor',
        scope: 'global',
        trigger: 'daily',
        metrics: ['ok'],
        stopRule: 'never',
        budget: 50000,
        notify: 'INBOX',
      },
    });
    expect(cmpCreate.statusCode).toBe(201);
    const cmpId = (cmpCreate.json() as { campaign: { campaign_id: string } }).campaign.campaign_id;

    const cmpPatch = await app.inject({
      method: 'PATCH',
      url: `/api/v1/campaigns/${cmpId}`,
      headers: { ...auth(), 'if-match': '"1"' },
      payload: { rawGoal: 'Edited goal', budget: 90000 },
    });
    expect(cmpPatch.statusCode).toBe(200);
    const cmpUpdated = (cmpPatch.json() as { campaign: { user_raw_goal: string; daily_token_budget: string | number } }).campaign;
    expect(cmpUpdated.user_raw_goal).toBe('Edited goal');
    expect(Number(cmpUpdated.daily_token_budget)).toBe(90000);

    const bbPost = await app.inject({
      method: 'POST',
      url: `/api/v1/campaigns/${cmpId}/blackboard`,
      headers: auth(),
      payload: { entryKey: 'plan-note', content: 'Check citadel', scope: 'MINISTRY' },
    });
    expect(bbPost.statusCode).toBe(201);
    const bbId = (bbPost.json() as { entry: { blackboard_id: string } }).entry.blackboard_id;

    const bbGetById = await app.inject({
      method: 'GET',
      url: `/api/v1/campaigns/${cmpId}/blackboard/${bbId}`,
      headers: auth(),
    });
    expect(bbGetById.statusCode).toBe(200);

    const schCreate = await app.inject({
      method: 'POST',
      url: '/api/v1/schedules',
      headers: auth(),
      payload: { title: 'Patrol A', timezone: 'Asia/Shanghai', mode: 'CRON', expression: '0 */2 * * *', targetRef: 'mayor', zoneId: 'zone.citadel', misfire: 'SKIP', kind: 'USER_CUSTOM' },
    });
    expect(schCreate.statusCode).toBe(201);
    const schId = (schCreate.json() as { schedule: { scheduleId: string } }).schedule.scheduleId;

    const schPatch = await app.inject({
      method: 'PATCH',
      url: `/api/v1/schedules/${schId}`,
      headers: { ...auth(), 'if-match': '"1"' },
      payload: { title: 'Patrol B', expression: '0 */3 * * *' },
    });
    expect(schPatch.statusCode).toBe(200);
    const schUpd = (schPatch.json() as { schedule: { wake_reason: string; cron_expr: string } }).schedule;
    expect(schUpd.wake_reason).toBe('Patrol B');
    expect(schUpd.cron_expr).toBe('0 */3 * * *');

    const ccCreate = await app.inject({
      method: 'POST',
      url: '/api/v1/concierge',
      headers: auth(),
      payload: { title: 'Pay bill', kind: 'BILL', trigger: 'tomorrow 9am', notify: 'INBOX' },
    });
    expect(ccCreate.statusCode).toBe(201);
    const ccItem = (ccCreate.json() as { item: { itemId: string; status: string; nextDueAt: string } }).item;
    expect(ccItem.status).toBe('UPCOMING');
    expect(new Date(ccItem.nextDueAt).getTime()).toBeGreaterThan(Date.now());

    const srCreate = await app.inject({
      method: 'POST',
      url: '/api/v1/sensor-rules',
      headers: auth(),
      payload: { name: 'High Latency', scope: 'zone.citadel', condition: 'latency > 500', duration: 60, quiet: 300 },
    });
    expect(srCreate.statusCode).toBe(201);
  });

  it('fixes silent no-op PATCHes on endpoints, models, playbooks, skills, and spend-mandates revise', async () => {
    const sec = await app.inject({
      method: 'POST',
      url: '/api/v1/vault/secrets',
      headers: auth(),
      payload: { displayName: 'Test Key', purpose: 'MODEL', secret: 'sk-dummy-123' },
    });
    expect(sec.statusCode).toBe(201);
    const secretAlias = (sec.json() as { secret: { secretAlias: string } }).secret.secretAlias;

    const epCreate = await app.inject({
      method: 'POST',
      url: '/api/v1/endpoints',
      headers: auth(),
      payload: { name: 'e2e-ep', protocol: 'OPENAI', baseUrl: 'https://example.invalid/v1', secretRef: secretAlias },
    });
    expect(epCreate.statusCode).toBe(201);
    const epId = (epCreate.json() as { endpoint: { endpoint_id: string } }).endpoint.endpoint_id;

    const epPatch = await app.inject({
      method: 'PATCH',
      url: `/api/v1/endpoints/${epId}`,
      headers: auth(),
      payload: { name: 'e2e-ep-renamed' },
    });
    expect(epPatch.statusCode).toBe(200);
    expect((epPatch.json() as { endpoint: { display_name: string } }).endpoint.display_name).toBe('e2e-ep-renamed');

    const mdCreate = await app.inject({
      method: 'POST',
      url: '/api/v1/models',
      headers: auth(),
      payload: { endpointId: epId, name: 'gpt-4o-mini', kind: 'CHAT', priority: 100, tags: ['fast'] },
    });
    expect(mdCreate.statusCode).toBe(201);
    const mdId = (mdCreate.json() as { model: { model_id: string } }).model.model_id;

    const mdPatch = await app.inject({
      method: 'PATCH',
      url: `/api/v1/models/${mdId}`,
      headers: auth(),
      payload: { priority: 250, tags: ['fast', 'tier:mayor'] },
    });
    expect(mdPatch.statusCode).toBe(200);
    const mdUpd = (mdPatch.json() as { model: { priority_weight: number; routing_tags: string[] } }).model;
    expect(mdUpd.priority_weight).toBe(250);
    expect(mdUpd.routing_tags).toEqual(['fast', 'tier:mayor']);

    const pbCreate = await app.inject({
      method: 'POST',
      url: '/api/v1/library/playbooks',
      headers: auth(),
      payload: { title: 'PB1', problem: 'Old problem', solution: 'Old sol' },
    });
    expect(pbCreate.statusCode).toBe(201);
    const pbBody = pbCreate.json() as {
      playbookId?: string;
      id?: string;
      playbook?: { playbookId?: string; playbook_id?: string };
    };
    const pbId = pbBody.playbook?.playbookId ?? pbBody.playbook?.playbook_id ?? pbBody.playbookId ?? pbBody.id;
    if (!pbId) throw new Error('NO_PB_ID: ' + JSON.stringify(pbBody));

    const pbPatch = await app.inject({
      method: 'PATCH',
      url: `/api/v1/library/playbooks/${pbId}`,
      headers: { ...auth(), 'if-match': '"1"' },
      payload: { title: 'PB1-Edited', solution: 'New sol' },
    });
    expect(pbPatch.statusCode).toBe(200);
    const pbUpd = (pbPatch.json() as { playbook: { pitfall_warning: string; proven_solution: string } }).playbook;
    expect(pbUpd.pitfall_warning).toBe('PB1-Edited');
    expect(pbUpd.proven_solution).toBe('New sol');

    const skCreate = await app.inject({
      method: 'POST',
      url: '/api/v1/skills',
      headers: auth(),
      payload: { title: 'my-skill', sourceRef: '# old', scope: 'GENERAL' },
    });
    expect(skCreate.statusCode).toBe(201);
    const skId = (skCreate.json() as { skill: { skill_id: string } }).skill.skill_id;

    const skPatch = await app.inject({
      method: 'PATCH',
      url: `/api/v1/skills/${skId}`,
      headers: auth(),
      payload: { title: 'My Skill Renamed', sourceRef: '# new markdown' },
    });
    expect(skPatch.statusCode).toBe(200);
    const skUpd = (skPatch.json() as { skill: { display_name: string; full_skill_markdown: string } }).skill;
    expect(skUpd.display_name).toBe('My Skill Renamed');
    expect(skUpd.full_skill_markdown).toBe('# new markdown');

    const smCreate = await app.inject({
      method: 'POST',
      url: '/api/v1/spend-mandates',
      headers: auth(),
      payload: { channelScope: 'all', purposes: ['CHAT'], currency: 'USD', perCall: 2, perDay: 50, mode: 'STANDING', validTo: '2027-01-01T00:00:00Z' },
    });
    expect(smCreate.statusCode).toBe(201);
    const smId = (smCreate.json() as { mandate: { mandate_id: string } }).mandate.mandate_id;

    const smRevise = await app.inject({
      method: 'POST',
      url: `/api/v1/spend-mandates/${smId}/revise`,
      headers: auth(),
      payload: { changes: { perDay: 120 }, expectedVersion: 1 },
    });
    expect(smRevise.statusCode).toBe(200);
    const revised = (smRevise.json() as { mandate: Record<string, unknown> }).mandate;
    expect(Number(revised['per_day_limit'] ?? revised['per_day'] ?? revised['perDay'])).toBe(120);
  });
});
