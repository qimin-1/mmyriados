import { Pool } from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { MockUpstreamLLMServer } from './__fixtures__/mock-llm-server.js';
import { MODEL_ROUTER_TEST_DDL, loadTestDatabaseUrl } from './__fixtures__/test-db.js';
import {
  BurstCircuitBreaker,
  EndpointSemaphorePool,
  InternalProxyTokenRegistry,
  ModelRouter,
  QuotaBlockedError,
  QuotaLedgerService,
  downgradeThinkingGear,
  getOwnerDateString,
  isThinkingParamError,
  mapThinkingParams,
  prepareMessagesForTurn,
  startInternalProxyServer,
} from './index.js';
import type { ChatMessage, SecretProviderPort } from './types.js';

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

describe.skipIf(!TEST_DB_READY)('ModelRouter, ThinkingAdapter, QuotaLedger & InternalProxy', () => {
  let pool: Pool;
  let mockServer: MockUpstreamLLMServer;
  let baseUrl: string;
  const secrets: Record<string, string> = {
    'VAULT:MOCK_PRIMARY': 'sk-mock-upstream-secret-primary-123456',
    'VAULT:MOCK_BACKUP': 'sk-mock-upstream-secret-backup-654321',
  };
  const getSecret: SecretProviderPort = async (ref) => {
    const val = secrets[ref];
    if (!val) throw new Error(`Missing mock secret ${ref}`);
    return val;
  };

  beforeAll(async () => {
    pool = new Pool({ connectionString: loadTestDatabaseUrl() });
    await pool.query(MODEL_ROUTER_TEST_DDL);
    mockServer = new MockUpstreamLLMServer();
    baseUrl = await mockServer.start();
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
       VALUES ('VAULT:MOCK_PRIMARY', 'Mock Primary', 'LLM_API_KEY'),
              ('VAULT:MOCK_BACKUP', 'Mock Backup', 'LLM_API_KEY')`,
    );
  });

  it('maps thinking gears, clamps unsupported gears, detects HTTP 400 errors, and preserves reasoning_content', () => {
    const noneRes = mapThinkingParams(
      'OPENAI_COMPAT',
      { thinking_capability: 'NONE', supported_thinking_gears: ['off'], preserve_reasoning_field: true },
      'high',
    );
    expect(noneRes.effectiveGear).toBe('off');
    expect(noneRes.clamped).toBe(true);
    expect(noneRes.params).toEqual({});

    const budgetRes = mapThinkingParams(
      'ANTHROPIC',
      {
        thinking_capability: 'TOKEN_BUDGET',
        supported_thinking_gears: ['off', 'low', 'medium', 'high', 'max'],
        preserve_reasoning_field: true,
      },
      'max',
    );
    expect(budgetRes.budgetTokens).toBe(32768);
    expect(budgetRes.stripTemperature).toBe(true);
    expect(budgetRes.params).toEqual({ thinking: { type: 'enabled', budget_tokens: 32768 } });

    const budgetLow = mapThinkingParams(
      'GEMINI',
      {
        thinking_capability: 'TOKEN_BUDGET',
        supported_thinking_gears: ['off', 'low', 'medium', 'high', 'max'],
        preserve_reasoning_field: true,
      },
      'low',
    );
    expect(budgetLow.budgetTokens).toBe(2048);
    expect(budgetLow.params).toEqual({ thinkingConfig: { thinkingBudget: 2048 } });

    const clampedSubset = mapThinkingParams(
      'OPENAI_COMPAT',
      {
        thinking_capability: 'GEARS_SUBSET',
        supported_thinking_gears: ['off', 'low', 'high'],
        preserve_reasoning_field: true,
      },
      'medium',
    );
    expect(clampedSubset.clamped).toBe(true);
    expect(clampedSubset.effectiveGear).toBe('low');

    const alwaysOn = mapThinkingParams(
      'OPENAI_COMPAT',
      {
        thinking_capability: 'ALWAYS_ON',
        supported_thinking_gears: ['off', 'medium', 'high'],
        preserve_reasoning_field: true,
      },
      'off',
    );
    expect(alwaysOn.effectiveGear).toBe('medium');
    expect(alwaysOn.clamped).toBe(true);
    expect(downgradeThinkingGear('high')).toBe('medium');

    expect(isThinkingParamError(400, "Unknown parameter: 'reasoning_effort'")).toBe(true);
    expect(isThinkingParamError(400, 'invalid_model: model_not_found')).toBe(false);
    expect(isThinkingParamError(500, 'reasoning_effort failed')).toBe(false);

    const msgs: ChatMessage[] = [
      { role: 'assistant', content: null, reasoning_content: 'hidden thought', tool_calls: [{ id: '1', type: 'function', function: { name: 'a', arguments: '{}' } }] },
    ];
    expect(prepareMessagesForTurn(msgs, true)[0]?.reasoning_content).toBe('hidden thought');
    expect(prepareMessagesForTurn(msgs, false)[0]?.reasoning_content).toBeUndefined();
  });

  it('fetches /v1/models, probes tool calling, and preserves reasoning_content across multi-turn tool calls', async () => {
    const router = new ModelRouter({ pool, getSecret });
    await router.createEndpoint({
      endpoint_id: 'ep_primary',
      display_name: 'Mock Primary',
      protocol_type: 'OPENAI_COMPAT',
      base_url: baseUrl,
      api_key_vault_ref: 'VAULT:MOCK_PRIMARY',
      stagger_jitter_ms: 0,
    });
    const model = await router.createModel({
      model_id: 'ep_primary:mock-chat-primary',
      endpoint_id: 'ep_primary',
      model_name: 'mock-chat-primary',
      preserve_reasoning_field: true,
    });
    expect(model.model_id).toBe('ep_primary:mock-chat-primary');

    const cloned = await router.cloneEndpoint('ep_primary', 'ep_cloned', 'Cloned');
    expect(cloned.base_url).toBe(baseUrl);

    const listed = await router.fetchUpstreamModels('ep_primary');
    expect(listed.map((m) => m.id)).toContain('mock-chat-primary');
    const ep = await router.getEndpoint('ep_primary');
    expect(ep?.available_models_cache.length).toBeGreaterThanOrEqual(4);

    const probe = await router.probeModel('ep_primary:mock-chat-primary');
    expect(probe.ok).toBe(true);
    expect(probe.supportsToolCalling).toBe(true);

    // Multi-turn tool call preserving reasoning_content
    const turn1 = await router.chatCompletion({
      modelId: 'ep_primary:mock-chat-primary',
      thinkingGear: 'medium',
      tools: [{ type: 'function', function: { name: 'check_status', parameters: { type: 'object', properties: {} } } }],
      messages: [{ role: 'user', content: 'Please USE_TOOL check_status' }],
    });
    expect(turn1.message.tool_calls?.[0]?.function.name).toBe('check_status');
    expect(turn1.message.reasoning_content).toBeTruthy();

    await router.chatCompletion({
      modelId: 'ep_primary:mock-chat-primary',
      thinkingGear: 'medium',
      messages: [
        { role: 'user', content: 'Please USE_TOOL check_status' },
        turn1.message,
        { role: 'tool', tool_call_id: 'call_mock_1', content: '{"ok":true}' },
      ],
    });
    const lastReq = mockServer.getRequests().at(-1);
    const sentAssistantMsg = (lastReq?.body?.messages as Array<Record<string, unknown>>)[1];
    expect(sentAssistantMsg?.reasoning_content).toBe(turn1.message.reasoning_content);
  });

  it('auto-retries within 200ms on HTTP 400 reasoning_effort error and updates DB thinking_capability to NONE', async () => {
    mockServer.setModelBehavior('mock-chat-no-thinking', {
      rejectReasoningEffort: true,
      responseText: 'recovered-without-thinking',
    });

    const router = new ModelRouter({ pool, getSecret });
    await router.createEndpoint({
      endpoint_id: 'ep_primary',
      display_name: 'Mock Primary',
      protocol_type: 'OPENAI_COMPAT',
      base_url: baseUrl,
      api_key_vault_ref: 'VAULT:MOCK_PRIMARY',
      stagger_jitter_ms: 0,
    });
    await router.createModel({
      model_id: 'ep_primary:mock-chat-no-thinking',
      endpoint_id: 'ep_primary',
      model_name: 'mock-chat-no-thinking',
      thinking_capability: 'AUTO_DETECT',
    });

    const res = await router.chatCompletion({
      modelId: 'ep_primary:mock-chat-no-thinking',
      thinkingGear: 'high',
      messages: [{ role: 'user', content: 'hello' }],
    });

    expect(res.message.content).toBe('recovered-without-thinking');
    expect(res.appliedThinkingGear).toBe('off');
    expect(res.thinkingAutoAdjusted).toBe(true);

    const reqs = mockServer.getRequests().filter((r) => r.url === '/v1/chat/completions');
    expect(reqs).toHaveLength(2);
    expect(reqs[0]?.body?.reasoning_effort).toBe('high');
    expect(reqs[1]?.body?.reasoning_effort).toBeUndefined();
    expect(reqs[1]!.receivedAtMs - reqs[0]!.receivedAtMs).toBeLessThan(200);

    const updatedModel = await router.getModel('ep_primary:mock-chat-no-thinking');
    expect(updatedModel?.thinking_capability).toBe('NONE');
    expect(updatedModel?.supported_thinking_gears).toEqual(['off']);
  });

  it('handles HTTP 429 cooldown failover, context clamping, semaphore concurrency, and graceful null embeddings', async () => {
    mockServer.setModelBehavior('mock-chat-primary', { always429: true, retryAfterSec: 30 });
    mockServer.setModelBehavior('mock-chat-backup', { responseText: 'backup-success' });

    const router = new ModelRouter({ pool, getSecret });
    await router.createEndpoint({
      endpoint_id: 'ep_primary',
      display_name: 'Primary',
      protocol_type: 'OPENAI_COMPAT',
      base_url: baseUrl,
      api_key_vault_ref: 'VAULT:MOCK_PRIMARY',
      stagger_jitter_ms: 0,
    });
    await router.createEndpoint({
      endpoint_id: 'ep_backup',
      display_name: 'Backup',
      protocol_type: 'OPENAI_COMPAT',
      base_url: baseUrl,
      api_key_vault_ref: 'VAULT:MOCK_BACKUP',
      stagger_jitter_ms: 0,
    });
    await router.createModel({
      model_id: 'ep_primary:mock-chat-primary',
      endpoint_id: 'ep_primary',
      model_name: 'mock-chat-primary',
      routing_tags: ['tier:workhorse'],
      priority_weight: 200,
    });
    await router.createModel({
      model_id: 'ep_backup:mock-chat-backup',
      endpoint_id: 'ep_backup',
      model_name: 'mock-chat-backup',
      routing_tags: ['tier:workhorse'],
      priority_weight: 100,
      physical_context_limit: 400,
    });

    // No embedding model enabled -> returns null for TRGM_ONLY_FALLBACK
    expect(await router.createEmbedding({ input: 'hello world' })).toBeNull();

    const longHistory: ChatMessage[] = [
      { role: 'system', content: 'System prompt stays.' },
      { role: 'user', content: 'A'.repeat(2000) },
      { role: 'assistant', content: 'B'.repeat(2000) },
      { role: 'user', content: 'Final short question' },
    ];
    const res = await router.chatCompletion({
      routingTag: 'tier:workhorse',
      thinkingGear: 'off',
      maxTokens: 100,
      messages: longHistory,
    });
    expect(res.modelId).toBe('ep_backup:mock-chat-backup');
    expect(res.message.content).toBe('backup-success');

    const epPrimary = await router.getEndpoint('ep_primary');
    expect(epPrimary?.cooldown_until).not.toBeNull();
    expect(epPrimary!.cooldown_until!.getTime()).toBeGreaterThan(Date.now());

    const sentMsgs = mockServer.getRequests().at(-1)?.body?.messages as Array<Record<string, unknown>>;
    expect(sentMsgs[0]?.content).toBe('System prompt stays.');
    expect(sentMsgs.at(-1)?.content).toBe('Final short question');
    expect(sentMsgs.length).toBeLessThan(longHistory.length);

    // Semaphore concurrency test (limit = 2)
    const sem = new EndpointSemaphorePool();
    let active = 0;
    let peak = 0;
    await Promise.all(
      Array.from({ length: 5 }, async () => {
        const rel = await sem.acquire('ep_test', 2);
        active += 1;
        peak = Math.max(peak, active);
        await new Promise((r) => setTimeout(r, 20));
        active -= 1;
        rel();
      }),
    );
    expect(peak).toBe(2);
  });

  it('enforces atomic quota ledgers, owner timezone, 4-color thresholds, SYSTEM_OVERHEAD, topup resume, and 5-min burst breaker', async () => {
    const utcCross = new Date('2026-12-07T01:00:00Z');
    expect(getOwnerDateString('Asia/Shanghai', utcCross)).toBe('2026-12-07');
    expect(getOwnerDateString('America/New_York', utcCross)).toBe('2026-12-06');

    const softStops: string[] = [];
    const redLocks: string[] = [];
    const quotaLedger = new QuotaLedgerService({
      pool,
      ownerTimezone: 'Asia/Shanghai',
      defaultZoneDailyLimit: 1000,
      defaultSystemOverheadDailyLimit: 500,
      burstLimitTokens: 1_500_000,
      onSoftStop: (e) => {
        softStops.push(`${e.ledger.scope_type}:${e.ledger.scope_id}`);
      },
      onRedLock: (e) => {
        redLocks.push(`${e.ledger.scope_type}:${e.ledger.scope_id}`);
      },
    });

    // 10 concurrent atomic increments
    await Promise.all(
      Array.from({ length: 10 }, () =>
        quotaLedger.recordUsage({
          endpointId: 'ep_1',
          endpointDailyQuota: 5000,
          usage: { promptTokens: 50, completionTokens: 30, thinkingTokens: 0, totalTokens: 80 },
          context: { zoneId: 'zone.foundry' },
        }),
      ),
    );
    const zoneAfterYellow = await quotaLedger.getLedger('ZONE', 'zone.foundry');
    expect(zoneAfterYellow?.consumed_tokens).toBe(800);
    expect(zoneAfterYellow?.threshold_state).toBe('YELLOW');

    // SYSTEM_OVERHEAD independent ledger
    await quotaLedger.recordUsage({
      endpointId: 'ep_1',
      endpointDailyQuota: 5000,
      usage: { promptTokens: 100, completionTokens: 20, thinkingTokens: 0, totalTokens: 120 },
      context: { isSystemOverhead: true },
    });
    const sysLedger = await quotaLedger.getLedger('SYSTEM_OVERHEAD', 'SYSTEM_OVERHEAD');
    expect(sysLedger?.consumed_tokens).toBe(120);
    expect((await quotaLedger.getLedger('ZONE', 'zone.foundry'))?.consumed_tokens).toBe(800);

    // Push zone to 100% -> ORANGE_SOFT_STOP
    await quotaLedger.recordUsage({
      endpointId: 'ep_1',
      endpointDailyQuota: 5000,
      usage: { promptTokens: 150, completionTokens: 50, thinkingTokens: 0, totalTokens: 200 },
      context: { zoneId: 'zone.foundry' },
    });
    expect(softStops).toContain('ZONE:zone.foundry');
    await expect(
      quotaLedger.checkPreFlight({ zoneId: 'zone.foundry' }),
    ).rejects.toBeInstanceOf(QuotaBlockedError);

    // topupAndTriggerResume restores GREEN and triggers resume callback
    const resumed = await quotaLedger.topupAndTriggerResume({
      scopeType: 'ZONE',
      scopeId: 'zone.foundry',
      topupTokens: 1000,
      onResume: async () => 3,
    });
    expect(resumed.ledger.threshold_state).toBe('GREEN');
    expect(resumed.resumedCount).toBe(3);

    // Push endpoint to RED_LOCKED
    await quotaLedger.recordUsage({
      endpointId: 'ep_1',
      endpointDailyQuota: 5000,
      usage: { promptTokens: 4000, completionTokens: 0, thinkingTokens: 0, totalTokens: 4000 },
    });
    expect(redLocks).toContain('ENDPOINT:ep_1');
    expect(await quotaLedger.isEndpointRedLocked('ep_1')).toBe(true);

    // 5-min BurstCircuitBreaker (1,500,000 tokens)
    const breaker = new BurstCircuitBreaker({ limitTokens: 1_500_000, windowMs: 300_000 });
    const t0 = 1_000_000;
    expect(breaker.record(800_000, t0).tripped).toBe(false);
    expect(breaker.record(700_001, t0 + 60_000).newlyTripped).toBe(true);
    expect(breaker.isTripped(t0 + 60_000)).toBe(true);
    breaker.reset();
    expect(breaker.isTripped(t0 + 60_000)).toBe(false);
  });

  it('serves blind internal LLM + Embeddings proxy with per-task bearer auth and secret scrubbing', async () => {
    mockServer.setModelBehavior('mock-chat-primary', {
      responseText: 'Answer with leaked sk-secretKey1234567890 inside text',
    });

    const router = new ModelRouter({ pool, getSecret });
    await router.createEndpoint({
      endpoint_id: 'ep_primary',
      display_name: 'Primary',
      protocol_type: 'OPENAI_COMPAT',
      base_url: baseUrl,
      api_key_vault_ref: 'VAULT:MOCK_PRIMARY',
      stagger_jitter_ms: 0,
    });
    await router.createModel({
      model_id: 'ep_primary:mock-chat-primary',
      endpoint_id: 'ep_primary',
      model_name: 'mock-chat-primary',
      model_kind: 'CHAT',
    });
    await router.createModel({
      model_id: 'ep_primary:mock-embed-1024',
      endpoint_id: 'ep_primary',
      model_name: 'mock-embed-1024',
      model_kind: 'EMBEDDING',
      embedding_dim: 1024,
      routing_tags: ['tier:embedding'],
    });

    const registry = new InternalProxyTokenRegistry();
    const token = registry.issueToken({
      taskId: 'task-1',
      zoneId: 'zone.foundry',
    });
    const proxy = await startInternalProxyServer({ router, tokenRegistry: registry });

    try {
      const unauth = await fetch(`${proxy.baseUrl}/v1/chat/completions`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ messages: [{ role: 'user', content: 'hi' }] }),
      });
      expect(unauth.status).toBe(401);

      const chatRes = await fetch(`${proxy.baseUrl}/v1/chat/completions`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({
          model: 'ep_primary:mock-chat-primary',
          messages: [{ role: 'user', content: 'hi' }],
        }),
      });
      expect(chatRes.status).toBe(200);
      const chatJson = (await chatRes.json()) as {
        choices: Array<{ message: { content: string } }>;
      };
      expect(chatJson.choices[0]?.message.content).toContain('[REDACTED_SECRET]');
      expect(chatJson.choices[0]?.message.content).not.toContain('sk-secretKey1234567890');

      const embRes = await fetch(`${proxy.baseUrl}/v1/embeddings`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({ input: 'hello embedding' }),
      });
      expect(embRes.status).toBe(200);
      const embJson = (await embRes.json()) as {
        data: Array<{ embedding: number[] }>;
      };
      expect(embJson.data[0]?.embedding).toHaveLength(1024);

      const zoneLedger = await router.quotaLedger.getLedger('ZONE', 'zone.foundry');
      expect(zoneLedger?.consumed_tokens).toBeGreaterThan(0);

      // Revoke token -> subsequent request 401
      registry.revokeToken(token);
      const afterRevoke = await fetch(`${proxy.baseUrl}/v1/embeddings`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({ input: 'hello' }),
      });
      expect(afterRevoke.status).toBe(401);
    } finally {
      await proxy.close();
    }
  });
});
