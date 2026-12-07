import type { ProtocolType } from '@ai-town/shared-types';
import { Pool } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  MODEL_ROUTER_TEST_DDL,
  loadEnvFileIfPresent,
  loadTestDatabaseUrl,
} from './__fixtures__/test-db.js';
import { ModelRouter } from './index.js';

loadEnvFileIfPresent();

const LIVE_API_KEY = process.env.TOWN_TEST_LLM_API_KEY?.trim() ?? '';
const LIVE_BASE_URL = process.env.TOWN_TEST_LLM_BASE_URL?.trim() ?? '';
const LIVE_MODEL = process.env.TOWN_TEST_LLM_MODEL?.trim() ?? '';
const LIVE_EMBED_MODEL = process.env.TOWN_TEST_EMBED_MODEL?.trim() ?? '';
const LIVE_PROTOCOL = (process.env.TOWN_TEST_LLM_PROTOCOL?.trim() || 'OPENAI_COMPAT') as ProtocolType;

describe.skipIf(!LIVE_API_KEY)('ModelRouter Live Upstream Integration', () => {
  let pool: Pool;
  let router: ModelRouter;

  beforeAll(async () => {
    pool = new Pool({ connectionString: loadTestDatabaseUrl() });
    await pool.query(MODEL_ROUTER_TEST_DDL);
    await pool.query(
      `INSERT INTO vault_secret_metadata (secret_alias, display_name, secret_category)
       VALUES ('VAULT:LIVE_TEST_LLM', 'Live Test Key', 'LLM_API_KEY')
       ON CONFLICT (secret_alias) DO NOTHING`,
    );

    router = new ModelRouter({
      pool,
      getSecret: async () => LIVE_API_KEY,
    });

    await router.deleteEndpoint('ep_live_test');
    await router.createEndpoint({
      endpoint_id: 'ep_live_test',
      display_name: 'Live Test Endpoint',
      protocol_type: LIVE_PROTOCOL,
      base_url: LIVE_BASE_URL,
      api_key_vault_ref: 'VAULT:LIVE_TEST_LLM',
      stagger_jitter_ms: 0,
    });
    await router.createModel({
      model_id: `ep_live_test:${LIVE_MODEL}`,
      endpoint_id: 'ep_live_test',
      model_name: LIVE_MODEL,
      model_kind: 'CHAT',
      thinking_capability: 'AUTO_DETECT',
    });
    if (LIVE_EMBED_MODEL) {
      await router.createModel({
        model_id: `ep_live_test:${LIVE_EMBED_MODEL}`,
        endpoint_id: 'ep_live_test',
        model_name: LIVE_EMBED_MODEL,
        model_kind: 'EMBEDDING',
        routing_tags: ['tier:embedding'],
      });
    }
  });

  afterAll(async () => {
    if (router) {
      await router.deleteEndpoint('ep_live_test');
    }
    if (pool) {
      await pool.end();
    }
  });

  it('lists upstream models and executes live chatCompletion + probe', async () => {
    const models = await router.fetchUpstreamModels('ep_live_test');
    expect(models.length).toBeGreaterThan(0);

    const chatRes = await router.chatCompletion({
      modelId: `ep_live_test:${LIVE_MODEL}`,
      thinkingGear: 'low',
      maxTokens: 64,
      messages: [{ role: 'user', content: 'Reply with exactly: PONG' }],
    });
    expect(chatRes.message.content).toBeTruthy();
    expect(chatRes.usage.totalTokens).toBeGreaterThan(0);

    const probe = await router.probeModel(`ep_live_test:${LIVE_MODEL}`);
    expect(probe.ok).toBe(true);
  });

  it.skipIf(!LIVE_EMBED_MODEL)('creates live embeddings when TOWN_TEST_EMBED_MODEL is configured', async () => {
    const embRes = await router.createEmbedding({
      modelId: `ep_live_test:${LIVE_EMBED_MODEL}`,
      input: 'AI Town OS live embedding verification',
    });
    expect(embRes).not.toBeNull();
    expect(embRes!.embeddings[0]!.length).toBeGreaterThan(0);
  });
});
