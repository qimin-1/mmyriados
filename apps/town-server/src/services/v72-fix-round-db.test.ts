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
import { recordEdgeEventTx } from '../ws/edge-protocol-v72.js';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../..');
const localTestEnv = path.join(REPO_ROOT, '.env.test.local');
dotenv.config({ path: existsSync(localTestEnv) ? localTestEnv : path.join(REPO_ROOT, '.env') });

const url = process.env['TEST_DATABASE_URL'];
const MIGRATIONS_DIR = path.join(REPO_ROOT, 'packages', 'kernel-core', 'migrations');
const SCHEMA = 'v72_fix_round_test';

/**
 * Regression coverage for the exhaustive real-usage fix round (console shapes +
 * SQL type/constraint defects). Each block previously failed with 400/404/412/500
 * or silently did the wrong thing before the fixes.
 */
describe.runIf(Boolean(url))('V7.2 exhaustive-usage fix round regressions', () => {
  let admin!: Pool;
  let pool!: Pool;
  let tempDir!: string;
  let ctx!: TownServerContext;
  let app!: FastifyInstance;
  let auth!: { authorization: string };

  beforeAll(async () => {
    tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'v72-fix-'));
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
      `INSERT INTO users (username, password_hash, role) VALUES ('fixowner', 'hash', 'OWNER') RETURNING user_id`,
    );
    const bearer = 'fix_' + crypto.randomBytes(16).toString('hex');
    await pool.query(
      `INSERT INTO auth_sessions (user_id, token_hash, expires_at) VALUES ($1::uuid, $2, NOW() + INTERVAL '1 hour')`,
      [u.rows[0]!.user_id, hashToken(bearer)],
    );
    auth = { authorization: `Bearer ${bearer}` };
  }, 120_000);

  afterAll(async () => {
    await app?.close();
    await pool?.end();
    await admin?.query(`DROP SCHEMA IF EXISTS ${SCHEMA} CASCADE`);
    await admin?.end();
    if (tempDir) await fs.rm(tempDir, { recursive: true, force: true });
  });

  it('agents: clone copies persona_card and duty transitions cast the state parameter', async () => {
    const list = await app.inject({ method: 'GET', url: '/api/v1/agents', headers: auth });
    const agents = (list.json() as { agents: Array<{ agent_id: string; persona_card: string }> }).agents;
    const template = agents[0]!;
    const clone = await app.inject({ method: 'POST', url: `/api/v1/agents/${template.agent_id}/clone`, headers: auth, payload: {} });
    expect(clone.statusCode).toBe(201);
    const cloned = (clone.json() as { agent: { agent_id: string; persona_card: string } }).agent;
    expect(cloned.persona_card).toBe(template.persona_card);
    for (const [act, state] of [
      ['pause', 'PAUSED'],
      ['resume', 'ON_DUTY'],
      ['retire', 'RETIRED'],
    ] as const) {
      const res = await app.inject({ method: 'POST', url: `/api/v1/agents/${cloned.agent_id}/${act}`, headers: auth, payload: {} });
      expect(res.statusCode).toBe(200);
      expect((res.json() as { agent: { personnel_state: string } }).agent.personnel_state).toBe(state);
    }
  });

  it('library docs: patch tags/sourceRef and replace sourceRef; memories status casts', async () => {
    const created = await app.inject({
      method: 'POST',
      url: '/api/v1/library/docs',
      headers: auth,
      payload: { title: 'Fix Doc', tags: ['a'], parts: [{ kind: 'TEXT', text: 'x' }] },
    });
    expect(created.statusCode).toBe(201);
    const doc = (created.json() as { doc: { document_id: string; revision: string | number } }).doc;

    const patched = await app.inject({
      method: 'PATCH',
      url: `/api/v1/library/docs/${doc.document_id}`,
      headers: { ...auth, 'if-match': `"${doc.revision}"` },
      payload: { title: 'Fix Doc 2', tags: ['a', 'b'], sourceRef: 'ref://manual' },
    });
    expect(patched.statusCode).toBe(200);
    const updated = (patched.json() as { doc: { tags: string[]; parts: Array<{ sourceRef?: string }> } }).doc;
    expect(updated.tags).toEqual(['a', 'b']);
    expect(updated.parts.some((p) => p.sourceRef === 'ref://manual')).toBe(true);

    const replaced = await app.inject({
      method: 'POST',
      url: `/api/v1/library/docs/${doc.document_id}/replace`,
      headers: auth,
      payload: { sourceRef: 'ref://replaced' },
    });
    expect(replaced.statusCode).toBe(200);
    const rep = (replaced.json() as { doc: { status: string; parts: Array<{ sourceRef?: string }> } }).doc;
    expect(rep.status).toBe('READY');
    expect(rep.parts.some((p) => p.sourceRef === 'ref://replaced')).toBe(true);

    const mem = await pool.query<{ memory_id: string }>(
      `INSERT INTO memories (namespace, category, content, status) VALUES ('fix', 'FACT', 'hello', 'ACTIVE') RETURNING memory_id`,
    );
    const mid = mem.rows[0]!.memory_id;
    const dep = await app.inject({ method: 'POST', url: `/api/v1/library/memories/${mid}/deprecate`, headers: auth, payload: {} });
    expect(dep.statusCode).toBe(200);
    expect((dep.json() as { memory: { status: string } }).memory.status).toBe('DEPRECATED');
    const res = await app.inject({ method: 'POST', url: `/api/v1/library/memories/${mid}/resolve-conflict`, headers: auth, payload: {} });
    expect(res.statusCode).toBe(200);
    expect((res.json() as { memory: { status: string } }).memory.status).toBe('ACTIVE');
  });

  it('decisions: check-and-open creates a real approval and snooze accepts runAt', async () => {
    const created = await app.inject({
      method: 'POST',
      url: '/api/v1/decision-items',
      headers: auth,
      payload: {
        sourceKey: 'fix-decision-1',
        purpose: 'fix round',
        proposedAction: {
          agentId: 'mayor',
          zoneId: 'zone.citadel',
          riskCategory: 'TEST_ACTION',
          actionSummary: 'fix round approval',
          callArgs: { x: 1 },
        },
      },
    });
    expect(created.statusCode).toBe(201);
    const id = (created.json() as { decision: { decision_id: string } }).decision.decision_id;

    const snooze = await app.inject({
      method: 'POST',
      url: `/api/v1/decision-items/${id}/snooze`,
      headers: auth,
      payload: { runAt: new Date(Date.now() + 3600_000).toISOString() },
    });
    expect(snooze.statusCode).toBe(200);

    const opened = await app.inject({
      method: 'POST',
      url: `/api/v1/decision-items/${id}/check-and-open`,
      headers: auth,
      payload: { factsDigest: 'd', decisionRev: 1 },
    });
    expect(opened.statusCode).toBe(201);
    const out = opened.json() as { approvalId: string; decision: { status: string } };
    expect(out.decision.status).toBe('APPROVAL_PENDING');
    const approval = await pool.query(`SELECT status FROM approval_requests WHERE approval_id = $1::uuid`, [out.approvalId]);
    expect(approval.rows[0]).toEqual({ status: 'PENDING' });

    const again = await app.inject({ method: 'POST', url: `/api/v1/decision-items/${id}/check-and-open`, headers: auth, payload: {} });
    expect(again.statusCode).toBe(409);
  });

  it('intakes: clarify accepts console answers as questions', async () => {
    const created = await app.inject({
      method: 'POST',
      url: '/api/v1/intakes',
      headers: auth,
      payload: { goal: 'fix intake goal', sourceRef: 'ref://intake', acceptance: 'ok' },
    });
    expect(created.statusCode).toBe(201);
    const id = (created.json() as { intake: { intake_id: string } }).intake.intake_id;
    const clarified = await app.inject({
      method: 'POST',
      url: `/api/v1/intakes/${id}/clarify`,
      headers: auth,
      payload: { answers: ['需要哪些材料？'], reason: 'e2e' },
    });
    expect(clarified.statusCode).toBe(200);
    expect((clarified.json() as { intake: { status: string } }).intake.status).toBe('NEEDS_INPUT');
  });

  it('incidents: console create/edit/mute/retest/merge use valid states and fields', async () => {
    const due = new Date(Date.now() + 7200_000).toISOString();
    const created = await app.inject({
      method: 'POST',
      url: '/api/v1/incidents',
      headers: auth,
      payload: { fingerprint: 'fix-inc-1', severity: 'ERROR', ownerAgentId: 'mayor', deadline: due, impact: 'first' },
    });
    expect(created.statusCode).toBe(201);
    const inc = (created.json() as { incident: { incident_id: string; owner_ref: string; evidence: unknown[]; due_at: string } }).incident;
    expect(inc.owner_ref).toBe('mayor');
    expect(inc.evidence).toHaveLength(1);
    expect(inc.due_at).toBeTruthy();

    const patched = await app.inject({
      method: 'PATCH',
      url: `/api/v1/incidents/${inc.incident_id}`,
      headers: auth,
      payload: { ownerAgentId: 'sentinel', deadline: due, impact: 'second' },
    });
    expect(patched.statusCode).toBe(200);
    const p = (patched.json() as { incident: { owner_ref: string; evidence: unknown[] } }).incident;
    expect(p.owner_ref).toBe('sentinel');
    expect(p.evidence).toHaveLength(2);

    const muted = await app.inject({
      method: 'POST',
      url: `/api/v1/incidents/${inc.incident_id}/mute-until`,
      headers: auth,
      payload: { validTo: due },
    });
    expect(muted.statusCode).toBe(200);
    expect((muted.json() as { incident: { muted_until: string } }).incident.muted_until).toBeTruthy();

    const retest = await app.inject({ method: 'POST', url: `/api/v1/incidents/${inc.incident_id}/retest`, headers: auth, payload: {} });
    expect(retest.statusCode).toBe(200);
    const r = retest.json() as { incident: { status: string; root_attempts: number }; diagnosis: unknown };
    expect(r.incident.root_attempts).toBe(2);
    expect(r.incident.status).toBe('OPEN');
    expect(r.diagnosis).toBeTruthy();

    const merged = await app.inject({
      method: 'POST',
      url: `/api/v1/incidents/${inc.incident_id}/merge`,
      headers: auth,
      payload: { targetRef: 'target-inc' },
    });
    expect(merged.statusCode).toBe(200);
    const m = (merged.json() as { incident: { status: string; resolved_at: string; followup_ref: string } }).incident;
    expect(m.status).toBe('RESOLVED');
    expect(m.resolved_at).toBeTruthy();
    expect(m.followup_ref).toBe('target-inc');
  });

  it('devices: pair defaults to a valid edge type and patch accepts console name/scope', async () => {
    const paired = await app.inject({ method: 'POST', url: '/api/v1/devices/pair', headers: auth, payload: {} });
    expect(paired.statusCode).toBe(201);
    expect((paired.json() as { deviceType: string }).deviceType).toBe('ANDROID_PIXEL_APP');

    const dev = await pool.query<{ instance_id: string }>(
      `INSERT INTO device_instances (device_id, device_type, label) VALUES ('fix-dev', 'ANDROID_PIXEL_APP', 'Old') RETURNING instance_id`,
    );
    const patched = await app.inject({
      method: 'PATCH',
      url: `/api/v1/devices/${dev.rows[0]!.instance_id}`,
      headers: auth,
      payload: { name: 'New', scope: 'grp-a' },
    });
    expect(patched.statusCode).toBe(200);
    const d = (patched.json() as { device: { label: string; group_name: string } }).device;
    expect(d.label).toBe('New');
    expect(d.group_name).toBe('grp-a');
  });

  it('concierge: stop-series keeps recurrence_rule non-null and patch accepts trigger', async () => {
    const created = await app.inject({
      method: 'POST',
      url: '/api/v1/concierge',
      headers: auth,
      payload: { title: 'Fix Reminder', kind: 'REMINDER', trigger: '2026-12-25T09:00', notify: 'INBOX' },
    });
    expect(created.statusCode).toBe(201);
    const item = (created.json() as { item: { itemId?: string; item_id?: string; version?: string | number } }).item;
    const id = item.itemId ?? item.item_id;
    const st = await app.inject({
      method: 'POST',
      url: `/api/v1/concierge/${id}/stop-series`,
      headers: auth,
      payload: {},
    });
    expect(st.statusCode).toBe(200);
    const out = (st.json() as { item: { status: string; recurrence_rule: string } }).item;
    expect(out.status).toBe('SERIES_STOPPED');
    expect(out.recurrence_rule).toBe('ONCE');

    const patched = await app.inject({
      method: 'PATCH',
      url: `/api/v1/concierge/${id}`,
      headers: { ...auth, 'if-match': '"2"' },
      payload: { title: 'Renamed', kind: 'ERRAND', trigger: '2026-12-26T10:30' },
    });
    expect(patched.statusCode).toBe(200);
    const p = (patched.json() as { item: { title: string; category: string; next_due_at: string } }).item;
    expect(p.title).toBe('Renamed');
    expect(p.category).toBe('ERRAND');
    expect(new Date(p.next_due_at).toISOString()).toBe('2026-12-26T02:30:00.000Z');
  });

  it('changes & nexus: verify does not apply, request-approval persists a pending row, edge guard returns 400/404', async () => {
    const created = await app.inject({
      method: 'POST',
      url: '/api/v1/changes',
      headers: auth,
      payload: { changes: { a: 1 }, nodeIds: ['n1'] },
    });
    expect(created.statusCode).toBe(201);
    const plan = (created.json() as { plan: { change_id: string; digest: string; state: string } }).plan;
    const verified = await app.inject({
      method: 'POST',
      url: `/api/v1/changes/${plan.change_id}/verify`,
      headers: auth,
      payload: { previewDigest: plan.digest },
    });
    expect(verified.statusCode).toBe(200);
    expect((verified.json() as { verified: boolean }).verified).toBe(true);
    const stateAfterVerify = await pool.query(`SELECT state FROM change_plans WHERE change_id = $1::uuid`, [plan.change_id]);
    expect(stateAfterVerify.rows[0]).toEqual({ state: 'PREVIEWED' });

    const mismatch = await app.inject({
      method: 'POST',
      url: `/api/v1/changes/${plan.change_id}/verify`,
      headers: auth,
      payload: { previewDigest: 'wrong-digest' },
    });
    expect(mismatch.statusCode).toBe(412);

    const asked = await app.inject({
      method: 'POST',
      url: `/api/v1/changes/${plan.change_id}/request-approval`,
      headers: auth,
      payload: {},
    });
    expect(asked.statusCode).toBe(200);
    const approvalId = (asked.json() as { approvalId: string }).approvalId;
    const ar = await pool.query(`SELECT risk_category, status FROM approval_requests WHERE approval_id = $1::uuid`, [approvalId]);
    expect(ar.rows[0]).toEqual({ risk_category: 'CHANGE_PLAN_APPLY', status: 'PENDING' });

    await pool.query(`INSERT INTO nexus_nodes (node_id, node_type, display_name) VALUES ('node.fix.a', 'SERVICE', 'A'), ('node.fix.b', 'SERVICE', 'B') ON CONFLICT DO NOTHING`);
    const edge = await pool.query<{ edge_id: string }>(
      `INSERT INTO nexus_edges (edge_id, upstream_node_id, downstream_node_id, relation_type)
       VALUES ($1::uuid, 'node.fix.a', 'node.fix.b', 'DEPENDS_ON') RETURNING edge_id`,
      [crypto.randomUUID()],
    );
    const missing = await app.inject({ method: 'POST', url: '/api/v1/nexus/mark-unrelated', headers: auth, payload: {} });
    expect(missing.statusCode).toBe(400);
    const bogus = await app.inject({
      method: 'POST',
      url: '/api/v1/nexus/confirm-relation',
      headers: auth,
      payload: { edgeId: crypto.randomUUID() },
    });
    expect(bogus.statusCode).toBe(404);
    const confirmed = await app.inject({
      method: 'POST',
      url: '/api/v1/nexus/confirm-relation',
      headers: auth,
      payload: { edgeId: edge.rows[0]!.edge_id },
    });
    expect(confirmed.statusCode).toBe(200);
    expect((confirmed.json() as { edge: { verified_by: string } }).edge.verified_by).toBeTruthy();
  });

  it('vault rotate preserves zone scope and category; skills publish/ignore-until ensure a version row', async () => {
    const created = await app.inject({
      method: 'POST',
      url: '/api/v1/vault/secrets',
      headers: auth,
      payload: {
        secretAlias: 'fix-secret',
        displayName: 'Fix Secret',
        secretCategory: 'LLM_API_KEY',
        allowedZoneIds: ['zone.vault'],
        plaintextValue: 'secret-one',
      },
    });
    expect(created.statusCode).toBe(201);
    const rotated = await app.inject({
      method: 'POST',
      url: '/api/v1/vault/secrets/fix-secret/rotate',
      headers: auth,
      payload: { secret: 'secret-two' },
    });
    expect(rotated.statusCode).toBe(200);
    const s = (rotated.json() as { secret: { secret_category: string; allowed_zone_ids: string[] } }).secret;
    expect(s.secret_category).toBe('LLM_API_KEY');
    expect(s.allowed_zone_ids).toEqual(['zone.vault']);

    const skill = await app.inject({
      method: 'POST',
      url: '/api/v1/skills',
      headers: auth,
      payload: {
        skillId: 'fix-skill',
        displayName: 'Fix Skill',
        domainCategory: 'GENERAL',
        briefTriggerDesc: 'fix round',
        fullSkillMarkdown: '# Fix Skill\n',
      },
    });
    expect(skill.statusCode).toBe(201);
    const before = await app.inject({ method: 'GET', url: '/api/v1/skills/fix-skill/versions', headers: auth });
    expect((before.json() as { versions: unknown[] }).versions).toHaveLength(0);
    const ignored = await app.inject({
      method: 'POST',
      url: '/api/v1/skills/fix-skill/ignore-until',
      headers: auth,
      payload: { until: '2026-12-31T00:00:00.000Z' },
    });
    expect(ignored.statusCode).toBe(200);
    expect((ignored.json() as { updated: number }).updated).toBe(1);
    const published = await app.inject({ method: 'POST', url: '/api/v1/skills/fix-skill/publish', headers: auth, payload: {} });
    expect(published.statusCode).toBe(200);
    expect((published.json() as { version: { state: string } }).version.state).toBe('PUBLISHED');
  });

  it('depot: URI references resolve to a link for pin/rename/share; list exposes effective link fields', async () => {
    const uri = 'depot://sha256:fixart/fix.txt';
    await pool.query(
      `INSERT INTO depot_artifacts (artifact_uri, sha256_hash, producer_zone_id, file_name, mime_type, byte_size, storage_rel_path)
       VALUES ($1, $2, 'zone.depot', 'fix.txt', 'text/plain', 3, 'objects/fi/fix.txt')`,
      [uri, 'f'.repeat(64)],
    );
    const enc = encodeURIComponent(uri);
    const pinned = await app.inject({ method: 'POST', url: `/api/v1/depot/${enc}/pin`, headers: auth, payload: {} });
    expect(pinned.statusCode).toBe(200);
    expect((pinned.json() as { link: { pinned: boolean; link_id: string } }).link.pinned).toBe(true);
    const pinnedLinkId = (pinned.json() as { link: { link_id: string } }).link.link_id;
    const detailByLink = await app.inject({ method: 'GET', url: `/api/v1/depot/${pinnedLinkId}`, headers: auth });
    expect(detailByLink.statusCode).toBe(200);
    expect((detailByLink.json() as { artifact: { artifact_uri: string } }).artifact.artifact_uri).toBe(uri);

    const renamed = await app.inject({
      method: 'POST',
      url: `/api/v1/depot/${enc}/rename`,
      headers: auth,
      payload: { name: 'renamed.txt' },
    });
    expect(renamed.statusCode).toBe(200);
    expect((renamed.json() as { link: { file_name: string } }).link.file_name).toBe('renamed.txt');

    const shared = await app.inject({
      method: 'POST',
      url: `/api/v1/depot/${enc}/share`,
      headers: auth,
      payload: { recipientRef: 'agent:fix' },
    });
    expect(shared.statusCode).toBe(201);
    const sharedId = (shared.json() as { link: { link_id: string } }).link.link_id;
    const revoked = await app.inject({ method: 'POST', url: `/api/v1/depot/${sharedId}/revoke-share`, headers: auth, payload: {} });
    expect(revoked.statusCode).toBe(200);
    expect((revoked.json() as { link: { revoked_at: string } }).link.revoked_at).toBeTruthy();
    const unknown = await app.inject({
      method: 'POST',
      url: `/api/v1/depot/${crypto.randomUUID()}/revoke-share`,
      headers: auth,
      payload: {},
    });
    expect(unknown.statusCode).toBe(404);

    const list = await app.inject({ method: 'GET', url: '/api/v1/depot', headers: auth });
    const rows = (list.json() as { artifacts: Array<Record<string, unknown>> }).artifacts;
    const row = rows.find((r) => r['artifact_uri'] === uri);
    expect(row?.['linkId']).toBeTruthy();
    expect(row?.['is_pinned']).toBe(true);
    expect(row?.['file_name']).toBe('renamed.txt');
  });

  it('edge event transaction records device/event/archive without aborting the transaction', async () => {
    const frame = {
      v: 1 as const,
      type: 'EDGE_EVENT' as const,
      deviceId: 'edge-fix-dev',
      idempotencyId: 'edge-fix-evt-1',
      category: 'SENSOR',
      sender: 'e2e',
      text: 'hello',
      occurredAt: new Date().toISOString(),
    };
    const first = await recordEdgeEventTx(
      pool,
      'edge-fix-dev',
      'LINUX_DAEMON',
      frame as Parameters<typeof recordEdgeEventTx>[3],
      '<UNTRUSTED>hello</UNTRUSTED>',
      'hello',
    );
    expect(first.duplicate).toBe(false);
    const second = await recordEdgeEventTx(
      pool,
      'edge-fix-dev',
      'LINUX_DAEMON',
      frame as Parameters<typeof recordEdgeEventTx>[3],
      '<UNTRUSTED>hello</UNTRUSTED>',
      'hello',
    );
    expect(second.duplicate).toBe(true);

    const dev = await pool.query(`SELECT device_id FROM device_instances WHERE device_id = 'edge-fix-dev'`);
    expect(dev.rowCount).toBe(1);
    const ev = await pool.query(`SELECT event_key FROM edge_events WHERE event_key = 'edge-fix-evt-1'`);
    expect(ev.rowCount).toBe(1);
    const arch = await pool.query(`SELECT event_category FROM archive_events WHERE source_id = 'edge-fix-dev'`);
    expect(arch.rowCount).toBe(1);
  });
});
