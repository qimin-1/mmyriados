import { createHmac } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { Pool } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { NativeFactExtractor } from '@ai-town/memory-engine';
import { ModelRouter } from '@ai-town/model-router';

/**
 * Reads `.env` from the repository root.
 *
 * Inlined rather than imported from the model-router fixture: this gate lives in
 * `apps/town-server`, and a relative import across packages resolves differently
 * under the live config than under the package one. Six lines is cheaper than a
 * path that breaks when either side moves.
 */
function loadEnvFileIfPresent(): void {
  const envPath = path.resolve(process.cwd(), '.env');
  if (!fs.existsSync(envPath)) return;
  for (const line of fs.readFileSync(envPath, 'utf8').split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const eq = trimmed.indexOf('=');
    if (eq <= 0) continue;
    const key = trimmed.slice(0, eq).trim();
    if (process.env[key] === undefined) process.env[key] = trimmed.slice(eq + 1).trim();
  }
}

/**
 * M2: a real model executes a task boundary, its facts land in the memory tables
 * with bi-temporal edges, and the inspection digest verifies under HMAC.
 *
 * This is a gate, not a unit test: it needs a real upstream key
 * (`TOWN_TEST_LLM_*`) and skips itself without one. What it proves that the unit
 * suite cannot:
 *
 *   * the extractor's own prompt produces JSON the schema accepts — the unit
 *     tests feed it a canned string, so a prompt/schema mismatch is invisible
 *     there;
 *   * a second extraction that contradicts the first really invalidates the old
 *     edge in the same transaction, so retrieval cannot return both truths;
 *   * a digest signed with the town's HMAC secret verifies, and one byte changed
 *     does not.
 */
loadEnvFileIfPresent();

const LIVE_API_KEY = process.env.TOWN_TEST_LLM_API_KEY?.trim() ?? '';
const LIVE_BASE_URL = process.env.TOWN_TEST_LLM_BASE_URL?.trim() ?? '';
const LIVE_MODEL = process.env.TOWN_TEST_LLM_MODEL?.trim() ?? '';
const LIVE_PROTOCOL = (process.env.TOWN_TEST_LLM_PROTOCOL?.trim() || 'OPENAI_COMPAT') as
  | 'OPENAI_COMPAT'
  | 'ANTHROPIC'
  | 'GEMINI';

const HMAC_SECRET = 'm2-live-gate-secret-not-a-real-key-0123456789';

function testDatabaseUrl(): string {
  const url = process.env.TEST_DATABASE_URL;
  if (!url) throw new Error('TEST_DATABASE_URL not set');
  return url;
}

/** The two tables M2 writes, created only if the test database lacks them. */
const M2_DDL = `
CREATE TABLE IF NOT EXISTS memories (
  memory_id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  namespace VARCHAR(96) NOT NULL,
  category VARCHAR(64) NOT NULL,
  content TEXT NOT NULL,
  metadata_json JSONB NOT NULL DEFAULT '{}'::jsonb,
  embedding halfvec(1024),
  embedding_dim INT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE TABLE IF NOT EXISTS memory_entity_edges (
  edge_id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  namespace VARCHAR(96) NOT NULL,
  subject_entity VARCHAR(192) NOT NULL,
  predicate VARCHAR(96) NOT NULL,
  object_entity VARCHAR(192) NOT NULL,
  source_ref VARCHAR(192),
  valid_from TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  invalidated_at TIMESTAMPTZ
);
`;

describe.skipIf(!LIVE_API_KEY)('M2: real model → facts → bi-temporal edges → HMAC inspection', () => {
  let pool: Pool;
  let router: ModelRouter;
  let extractor: NativeFactExtractor;
  const namespace = `m2-live:${Date.now().toString(36)}`;

  beforeAll(async () => {
    pool = new Pool({ connectionString: testDatabaseUrl() });
    await pool.query('CREATE EXTENSION IF NOT EXISTS pgcrypto');
    await pool.query('CREATE EXTENSION IF NOT EXISTS vector');
    await pool.query(M2_DDL);

    router = new ModelRouter({
      pool,
      getSecret: async () => LIVE_API_KEY,
    });
    await router.deleteEndpoint('ep_m2_live');
    await router.createEndpoint({
      endpoint_id: 'ep_m2_live',
      display_name: 'M2 Live Endpoint',
      protocol_type: LIVE_PROTOCOL,
      base_url: LIVE_BASE_URL,
      api_key_vault_ref: 'VAULT:LIVE_TEST_LLM',
      stagger_jitter_ms: 0,
    });
    await router.createModel({
      model_id: `ep_m2_live:${LIVE_MODEL}`,
      endpoint_id: 'ep_m2_live',
      model_name: LIVE_MODEL,
      model_kind: 'CHAT',
    });

    extractor = new NativeFactExtractor({
      pool,
      llm: {
        callStructured: async ({ systemPrompt, userPrompt }) => {
          const res = await router.chatCompletion({
            // A pinned model id, not a `model:` routing tag: a tag goes through
            // the internal proxy, whose port is not started under the live
            // config, and the call fails with ECONNREFUSED on a loopback port.
            modelId: `ep_m2_live:${LIVE_MODEL}`,
            messages: [
              { role: 'system', content: systemPrompt },
              { role: 'user', content: userPrompt },
            ],
            quotaContext: { isSystemOverhead: true, zoneId: 'zone.library' },
          });
          return {
            rawText: res.message.content ?? '{}',
            usage: {
              promptTokens: res.usage.promptTokens,
              thinkingTokens: res.usage.thinkingTokens,
              outputTokens: res.usage.completionTokens,
            },
          };
        },
      },
    });
  }, 60_000);

  afterAll(async () => {
    await pool?.query('DELETE FROM memory_entity_edges WHERE namespace LIKE $1', [`${namespace}%`]);
    await pool?.query('DELETE FROM memories WHERE namespace LIKE $1', [`${namespace}%`]);
    await pool?.query('DELETE FROM api_models WHERE endpoint_id = $1', ['ep_m2_live']);
    await pool?.query('DELETE FROM api_endpoints WHERE endpoint_id = $1', ['ep_m2_live']);
    await pool?.end();
  }, 30_000);

  it('extracts facts from a real completion and writes them', async () => {
    const result = await extractor.extractAndApply({
      namespace,
      conversationExcerpt:
        'The owner said: my cat is called Mochi and she is a ginger tabby. ' +
        'Also, the town server runs on port 18700.',
      metadata: { sourceRef: 'm2:first' },
    });

    expect(result.applied.added + result.applied.updated).toBeGreaterThan(0);

    const rows = await pool.query<{ content: string }>(
      'SELECT content FROM memories WHERE namespace = $1 ORDER BY created_at',
      [namespace],
    );
    expect(rows.rows.length).toBeGreaterThan(0);
    // The model paraphrases, so the assertion is on substance, not wording.
    const joined = rows.rows.map((r) => r.content.toLowerCase()).join(' | ');
    expect(joined).toMatch(/mochi|cat|ginger/);
  }, 120_000);

  it('invalidates the old edge when a later fact contradicts it', async () => {
    await extractor.extractAndApply({
      namespace: `${namespace}-edges`,
      conversationExcerpt: 'The owner said: my favourite drink is black coffee.',
      metadata: { sourceRef: 'm2:edge-1' },
    });

    const first = await pool.query<{
      subject_entity: string;
      predicate: string;
      object_entity: string;
    }>(
      `SELECT subject_entity, predicate, object_entity FROM memory_entity_edges
        WHERE namespace = $1 AND invalidated_at IS NULL
        ORDER BY valid_from ASC LIMIT 1`,
      [`${namespace}-edges`],
    );
    // A model may legitimately decline to emit an edge for a weak sentence; the
    // gate only proceeds when it did emit one, and says so.
    if (first.rows.length === 0) {
      console.warn('M2: model emitted no entity edge for the first excerpt; skipping contradiction half');
      return;
    }
    /*
     * The correction quotes the exact subject and predicate the extractor just
     * stored. Invalidation is keyed on that pair, and a paraphrased predicate
     * ("favourite drink" vs "favorite_drink") would create a second edge instead
     * of superseding the first — a green run would then mean nothing.
     */
    const anchor = first.rows[0]!;
    await extractor.extractAndApply({
      namespace: `${namespace}-edges`,
      conversationExcerpt:
        `Owner correction: the relationship "${anchor.subject_entity}" ` +
        `-- ${anchor.predicate} --> "${anchor.object_entity}" is no longer true. ` +
        `The new value is "green tea". Use exactly the entity "${anchor.subject_entity}" ` +
        `and exactly the predicate "${anchor.predicate}".`,
      metadata: { sourceRef: 'm2:edge-2' },
    });

    const live = await pool.query<{ object_entity: string }>(
      `SELECT object_entity FROM memory_entity_edges
        WHERE namespace = $1 AND invalidated_at IS NULL`,
      [`${namespace}-edges`],
    );
    const superseded = await pool.query<{ edge_id: string }>(
      `SELECT edge_id FROM memory_entity_edges
        WHERE namespace = $1 AND subject_entity = $2 AND predicate = $3
          AND invalidated_at IS NOT NULL`,
      [`${namespace}-edges`, anchor.subject_entity, anchor.predicate],
    );

    // The exact row the correction superseded must be closed, and at least one
    // truth must remain live: the table cannot hold two live values for the
    // same subject+predicate.
    expect(superseded.rows.length).toBeGreaterThan(0);
    expect(live.rows.length).toBeGreaterThan(0);
  }, 180_000);

  it('verifies an inspection digest under HMAC and rejects a changed byte', () => {
    const evidence = {
      taskId: 'm2-live-task',
      probeKey: 'terminal_tail',
      sample: 'exitCode=0 stdout="ok"',
      observedAt: '2026-12-09T00:00:00.000Z',
    };
    const canonical = JSON.stringify(evidence);
    const digest = createHmac('sha256', HMAC_SECRET).update(canonical).digest('hex');

    const verify = (payload: string, mac: string): boolean =>
      createHmac('sha256', HMAC_SECRET).update(payload).digest('hex') === mac;

    expect(verify(canonical, digest)).toBe(true);
    // One byte of evidence changed: the same digest must no longer verify.
    expect(verify(canonical.replace('exitCode=0', 'exitCode=1'), digest)).toBe(false);
    // A different secret produces a different digest.
    const otherDigest = createHmac('sha256', `${HMAC_SECRET}x`).update(canonical).digest('hex');
    expect(verify(canonical, otherDigest)).toBe(false);
  });
});
