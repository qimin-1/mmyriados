import { Pool } from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { MockUpstreamLLMServer } from './__fixtures__/mock-llm-server.js';
import { MODEL_ROUTER_TEST_DDL, loadTestDatabaseUrl } from './__fixtures__/test-db.js';
import {
  ModelRouter,
  QuotaLedgerService,
  buildChatRequest,
  computeStaggerJitterMs,
  parseChatResponse,
  parseModelsListResponse,
} from './index.js';

// These suites talk to a real PostgreSQL database. Without one they would throw
// in beforeAll and fail the whole run, which reads as "the code is broken" to
// somebody who just cloned the repo. Skipping is the honest outcome: nothing was
// verified, so nothing passes and nothing fails.
// Ask the same helper the suite itself uses, instead of reading process.env:
// `loadTestDatabaseUrl` also loads the repo's `.env` first, so a machine that is
// configured through that file would otherwise look unconfigured here.
function probeTestDatabase(): boolean {
  try {
    loadTestDatabaseUrl();
    return true;
  } catch {
    return false;
  }
}
const TEST_DB_READY = probeTestDatabase();
if (!TEST_DB_READY) {
  console.warn(
    '[skip] no test database configured — database-backed suites are skipped. ' +
      'Set TEST_DATABASE_URL (see CONTRIBUTING.md) to run them.',
  );
}

describe.skipIf(!TEST_DB_READY)('Multi-protocol codecs, jitter bounds, and YELLOW worker downgrade', () => {
  let pool: Pool;
  let mockServer: MockUpstreamLLMServer;

  beforeAll(async () => {
    pool = new Pool({ connectionString: loadTestDatabaseUrl() });
    await pool.query(MODEL_ROUTER_TEST_DDL);
    mockServer = new MockUpstreamLLMServer();
    await mockServer.start();
  });

  afterAll(async () => {
    await mockServer.stop();
    await pool.end();
  });

  beforeEach(async () => {
    mockServer.reset();
    await pool.query('TRUNCATE TABLE api_models, api_endpoints, quota_ledgers, vault_secret_metadata CASCADE');
    await pool.query(
      `INSERT INTO vault_secret_metadata (secret_alias, display_name, secret_category)
       VALUES ('VAULT:MOCK_KEY', 'Mock Key', 'LLM_API_KEY')`,
    );
  });

  it('builds and parses OPENAI_RESPONSES, ANTHROPIC, and GEMINI payloads and computes 300~1500ms jitter', () => {
    for (let i = 0; i < 30; i++) {
      const jitter = computeStaggerJitterMs(1500);
      expect(jitter).toBeGreaterThanOrEqual(300);
      expect(jitter).toBeLessThanOrEqual(1500);
    }
    expect(computeStaggerJitterMs(0)).toBe(0);

    const respReq = buildChatRequest({
      protocol: 'OPENAI_RESPONSES',
      modelName: 'gpt-5',
      apiKey: 'k',
      messages: [
        { role: 'system', content: 'sys' },
        { role: 'user', content: 'hi' },
      ],
      preserveReasoningField: true,
      thinkingParams: { reasoning: { effort: 'medium' } },
      stripTemperature: false,
    });
    expect(respReq.path).toBe('/responses');
    expect(respReq.body.instructions).toBe('sys');
    const respParsed = parseChatResponse('OPENAI_RESPONSES', {
      id: 'resp_1',
      status: 'completed',
      output: [
        { type: 'reasoning', summary: [{ text: 'thought' }] },
        { type: 'message', content: [{ text: 'hello' }] },
      ],
      usage: { input_tokens: 10, output_tokens: 5, output_tokens_details: { reasoning_tokens: 3 } },
    });
    expect(respParsed.message.content).toBe('hello');
    expect(respParsed.message.reasoning_content).toBe('thought');
    expect(respParsed.usage.thinkingTokens).toBe(3);

    const gemModels = parseModelsListResponse('GEMINI', {
      models: [{ name: 'models/gemini-2.5-flash', displayName: 'Gemini 2.5 Flash', inputTokenLimit: 1000000 }],
    });
    expect(gemModels[0]?.id).toBe('gemini-2.5-flash');
    expect(gemModels[0]?.contextLimit).toBe(1000000);
  });

  it('executes ANTHROPIC endpoint chat and downgrades worker NPC thinking gear on YELLOW quota', async () => {
    const quotaLedger = new QuotaLedgerService({
      pool,
      defaultZoneDailyLimit: 1000,
    });
    await quotaLedger.recordAtomicDelta({
      scopeType: 'ZONE',
      scopeId: 'zone.workshop',
      virtualLimitTokens: 1000,
      usage: { promptTokens: 800, completionTokens: 0, thinkingTokens: 0, totalTokens: 800 },
    });

    const router = new ModelRouter({
      pool,
      getSecret: async () => 'sk-ant-mock-123456',
      quotaLedger,
    });
    await router.createEndpoint({
      endpoint_id: 'ep_anthropic',
      display_name: 'Mock Anthropic',
      protocol_type: 'ANTHROPIC',
      base_url: mockServer.baseUrl,
      api_key_vault_ref: 'VAULT:MOCK_KEY',
      stagger_jitter_ms: 0,
    });
    await router.createModel({
      model_id: 'ep_anthropic:claude-sonnet',
      endpoint_id: 'ep_anthropic',
      model_name: 'claude-sonnet',
      thinking_capability: 'TOKEN_BUDGET',
    });

    const res = await router.chatCompletion({
      modelId: 'ep_anthropic:claude-sonnet',
      thinkingGear: 'high',
      temperature: 0.7,
      messages: [{ role: 'user', content: 'test yellow downgrade' }],
      quotaContext: {
        zoneId: 'zone.workshop',
        isWorkerNpc: true,
      },
    });

    expect(res.appliedThinkingGear).toBe('medium');
    expect(res.message.content).toBe('anthropic-ok:claude-sonnet');
    expect(res.message.thinking_blocks?.[0]?.signature).toBe('sig_abc');
    const lastBody = mockServer.getRequests().at(-1)?.body;
    expect(lastBody?.temperature).toBeUndefined();
    expect(lastBody?.thinking).toEqual({ type: 'enabled', budget_tokens: 8192 });
  });
});
