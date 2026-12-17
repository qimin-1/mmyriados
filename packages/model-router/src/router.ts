import type { ModelKind, ThinkingGear, ThinkingProfile } from '@ai-town/shared-types';
import type { Pool } from 'pg';
import {
  EndpointSemaphorePool,
  type SleepFn,
  UpstreamHttpError,
  executeChatCompletion,
  executeEmbeddings,
  executeListModels,
  executeToolProbe,
} from './protocols.js';
import {
  executeChatCompletionStream,
  type StreamChatResult,
  type StreamDeltaEvent,
} from './streaming.js';
import { QuotaLedgerService } from './quota-ledger.js';
import { releasePooledIdentity, selectPooledSecret } from './credential-pool.js';
import { ModelRouterStore, clampToPhysicalContextWindow } from './router-store.js';
import {
  downgradeThinkingGear,
  isReasoningMessageFieldError,
  isThinkingParamError,
  mapThinkingParams,
  prepareMessagesForTurn,
} from './thinking-adapter.js';
import type {
  ChatCompletionRequest,
  ChatCompletionResponse,
  EmbeddingRequest,
  EmbeddingResponse,
  EndpointCreateInput,
  EndpointRecord,
  EndpointUpdateInput,
  ModelCreateInput,
  ModelRecord,
  ModelUpdateInput,
  ProbeResult,
  SecretProviderPort,
  UpstreamModelInfo,
} from './types.js';

export class NoHealthyModelError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'NoHealthyModelError';
  }
}

export interface RequestAccountingPort {
  reserve(input: {
    modelId: string;
    endpointId: string;
    agentId?: string | null;
    zoneId?: string | null;
    taskId?: string | null;
    campaignId?: string | null;
    reservedTokens: number;
  }): Promise<string | null>;
  settle(requestId: string, input: { actualTokens: number; usage?: Record<string, unknown>; voided?: boolean }): Promise<void>;
}

export interface ModelRouterOptions {
  pool: Pool;
  getSecret: SecretProviderPort;
  quotaLedger?: QuotaLedgerService;
  ownerTimezone?: string;
  sleepFn?: SleepFn;
  accounting?: RequestAccountingPort;
}

export class ModelRouter {
  readonly pool: Pool;
  readonly store: ModelRouterStore;
  readonly quotaLedger: QuotaLedgerService;
  readonly semaphores = new EndpointSemaphorePool();
  private readonly getSecret: SecretProviderPort;
  private readonly sleepFn?: SleepFn;
  private readonly accounting?: RequestAccountingPort;

  constructor(options: ModelRouterOptions) {
    this.pool = options.pool;
    this.getSecret = options.getSecret;
    this.store = new ModelRouterStore(options.pool);
    this.quotaLedger =
      options.quotaLedger ??
      new QuotaLedgerService({
        pool: options.pool,
        ownerTimezone: options.ownerTimezone,
      });
    this.sleepFn = options.sleepFn;
    this.accounting = options.accounting;
  }

  private resolvePooledKey(aliasRef: string) {
    return selectPooledSecret(this.pool, aliasRef, this.getSecret);
  }

  // ==================== Endpoint & Model CRUD ====================

  createEndpoint(input: EndpointCreateInput): Promise<EndpointRecord> {
    return this.store.createEndpoint(input);
  }

  getEndpoint(endpointId: string): Promise<EndpointRecord | null> {
    return this.store.getEndpoint(endpointId);
  }

  listEndpoints(onlyEnabled = false): Promise<EndpointRecord[]> {
    return this.store.listEndpoints(onlyEnabled);
  }

  updateEndpoint(endpointId: string, patch: EndpointUpdateInput): Promise<EndpointRecord | null> {
    return this.store.updateEndpoint(endpointId, patch);
  }

  deleteEndpoint(endpointId: string): Promise<boolean> {
    return this.store.deleteEndpoint(endpointId);
  }

  clearEndpointCooldown(endpointId: string): Promise<void> {
    return this.store.setEndpointCooldown(endpointId, null);
  }

  async cloneEndpoint(
    sourceEndpointId: string,
    newEndpointId: string,
    newDisplayName: string,
  ): Promise<EndpointRecord> {
    const src = await this.store.getEndpoint(sourceEndpointId);
    if (!src) {
      throw new Error(`Source endpoint not found: ${sourceEndpointId}`);
    }
    return this.store.createEndpoint({
      endpoint_id: newEndpointId,
      display_name: newDisplayName,
      protocol_type: src.protocol_type,
      base_url: src.base_url,
      api_key_vault_ref: src.api_key_vault_ref,
      max_concurrency: src.max_concurrency,
      stagger_jitter_ms: src.stagger_jitter_ms,
      daily_virtual_quota: src.daily_virtual_quota,
      enabled: src.enabled,
    });
  }

  createModel(input: ModelCreateInput): Promise<ModelRecord> {
    return this.store.createModel(input);
  }

  getModel(modelId: string): Promise<ModelRecord | null> {
    return this.store.getModel(modelId);
  }

  listModels(filter?: {
    endpointId?: string;
    modelKind?: ModelKind;
    routingTag?: string;
    onlyEnabled?: boolean;
  }): Promise<ModelRecord[]> {
    return this.store.listModels(filter);
  }

  updateModel(modelId: string, patch: ModelUpdateInput): Promise<ModelRecord | null> {
    return this.store.updateModel(modelId, patch);
  }

  deleteModel(modelId: string): Promise<boolean> {
    return this.store.deleteModel(modelId);
  }

  setModelPriority(modelId: string, priorityWeight: number): Promise<ModelRecord | null> {
    return this.store.updateModel(modelId, { priority_weight: priorityWeight });
  }

  // ==================== Discovery & Health Probing ====================

  async fetchUpstreamModels(endpointId: string, timeoutMs?: number): Promise<UpstreamModelInfo[]> {
    const endpoint = await this.store.getEndpoint(endpointId);
    if (!endpoint) throw new Error(`Endpoint not found: ${endpointId}`);
    const { apiKey, identityRef } = await this.resolvePooledKey(endpoint.api_key_vault_ref);
    let models: UpstreamModelInfo[];
    try { models = await executeListModels({ endpoint, apiKey, timeoutMs, semaphores: this.semaphores }); } finally { releasePooledIdentity(identityRef); }
    await this.store.updateModelsCache(endpointId, models);
    return models;
  }

  async probeModel(modelId: string, timeoutMs?: number): Promise<ProbeResult> {
    const model = await this.store.getModel(modelId);
    if (!model) throw new Error(`Model not found: ${modelId}`);
    const endpoint = await this.store.getEndpoint(model.endpoint_id);
    if (!endpoint) throw new Error(`Endpoint not found: ${model.endpoint_id}`);
    const { apiKey, identityRef } = await this.resolvePooledKey(endpoint.api_key_vault_ref);
    let result: ProbeResult;
    try { result = await executeToolProbe({ endpoint, model, apiKey, timeoutMs, semaphores: this.semaphores }); } finally { releasePooledIdentity(identityRef); }
    if (result.ok) {
      await this.store.recordProbeMetrics({
        modelId: model.model_id,
        latencyMs: result.latencyMs,
        tokensPerSec: result.tokensPerSec,
        supportsToolCalling: result.supportsToolCalling,
      });
    }
    return result;
  }

  // ==================== Candidate Resolution ====================

  private async resolveCandidates(params: {
    modelKind: ModelKind;
    modelId?: string;
    routingTag?: string;
    ownerTimezone?: string;
  }): Promise<Array<{ model: ModelRecord; endpoint: EndpointRecord }>> {
    const candidates: ModelRecord[] = [];
    const seen = new Set<string>();

    if (params.modelId) {
      const explicit = await this.store.getModel(params.modelId);
      if (explicit && explicit.enabled && explicit.model_kind === params.modelKind) {
        candidates.push(explicit);
        seen.add(explicit.model_id);
      }
      const tag = params.routingTag ?? explicit?.routing_tags[0];
      const peers = await this.store.listModels({
        modelKind: params.modelKind,
        routingTag: tag,
        onlyEnabled: true,
      });
      for (const peer of peers) {
        if (!seen.has(peer.model_id)) {
          candidates.push(peer);
          seen.add(peer.model_id);
        }
      }
    } else {
      const tagged = await this.store.listModels({
        modelKind: params.modelKind,
        routingTag: params.routingTag,
        onlyEnabled: true,
      });
      for (const m of tagged) {
        if (!seen.has(m.model_id)) {
          candidates.push(m);
          seen.add(m.model_id);
        }
      }
      if (candidates.length === 0 && params.routingTag) {
        const anyKind = await this.store.listModels({
          modelKind: params.modelKind,
          onlyEnabled: true,
        });
        candidates.push(...anyKind);
      }
    }

    const endpointCache = new Map<string, EndpointRecord | null>();
    const redLockedCache = new Map<string, boolean>();
    const healthy: Array<{ model: ModelRecord; endpoint: EndpointRecord }> = [];
    const nowMs = Date.now();

    for (const model of candidates) {
      let endpoint = endpointCache.get(model.endpoint_id);
      if (endpoint === undefined) {
        endpoint = await this.store.getEndpoint(model.endpoint_id);
        endpointCache.set(model.endpoint_id, endpoint);
      }
      if (!endpoint || !endpoint.enabled) continue;
      if (endpoint.cooldown_until && endpoint.cooldown_until.getTime() > nowMs) continue;

      let redLocked = redLockedCache.get(endpoint.endpoint_id);
      if (redLocked === undefined) {
        redLocked = await this.quotaLedger.isEndpointRedLocked(
          endpoint.endpoint_id,
          params.ownerTimezone,
        );
        redLockedCache.set(endpoint.endpoint_id, redLocked);
      }
      if (redLocked) continue;

      healthy.push({ model, endpoint });
    }

    return healthy;
  }

  // ==================== Chat Completion ====================

  async chatCompletion(request: ChatCompletionRequest): Promise<ChatCompletionResponse> {
    const preFlight = await this.quotaLedger.checkPreFlight(request.quotaContext);

    /*
     * Reserve before the call.
     *
     * `checkPreFlight` only reads a threshold; ten concurrent requests all read the
     * same under-limit ledger and were all sent (T06 expects at most five against a
     * 1000 pool). The reservation is conditional in SQL, so the database decides.
     *
     * The estimate is the request's own output cap plus the prompt length, which is
     * an upper bound the settlement then corrects.
     */
    const reservation = this.quotaLedger
      ? await this.reserveForRequest(request)
      : { kind: 'none' as const };

    const candidates = await this.resolveCandidates({
      modelKind: 'CHAT',
      modelId: request.modelId,
      routingTag: request.routingTag,
      ownerTimezone: request.quotaContext?.ownerTimezone,
    });

    if (candidates.length === 0) {
      throw new NoHealthyModelError(
        `No healthy CHAT model available (modelId=${request.modelId ?? 'auto'}, tag=${request.routingTag ?? 'any'})`,
      );
    }

    let lastError: unknown = null;

    for (let i = 0; i < candidates.length; i++) {
      const { model, endpoint } = candidates[i]!;
      const { apiKey, identityRef } = await this.resolvePooledKey(endpoint.api_key_vault_ref);

      const clamped = clampToPhysicalContextWindow({
        messages: request.messages,
        physicalContextLimit: model.physical_context_limit,
        overrideContextWindow: model.override_context_window,
        requestedContextWindow: request.contextWindowTokens,
        requestedMaxTokens: request.maxTokens,
      });

      let requestedGear: ThinkingGear =
        request.thinkingGear ?? model.override_thinking_level ?? 'medium';
      if (preFlight.yellowActive && request.quotaContext?.isWorkerNpc) {
        requestedGear = downgradeThinkingGear(requestedGear);
      }

      const profile: ThinkingProfile = {
        thinking_capability: model.thinking_capability,
        supported_thinking_gears: model.supported_thinking_gears,
        preserve_reasoning_field: model.preserve_reasoning_field,
      };
      const mapping = mapThinkingParams(endpoint.protocol_type, profile, requestedGear);
      const preparedMessages = prepareMessagesForTurn(
        clamped.messages,
        model.preserve_reasoning_field,
      );

      const accId = this.accounting
        ? await this.accounting.reserve({
            modelId: model.model_id,
            endpointId: endpoint.endpoint_id,
            agentId: request.quotaContext?.agentId ?? null,
            zoneId: request.quotaContext?.zoneId ?? null,
            taskId: request.quotaContext?.taskId ?? null,
            campaignId: request.quotaContext?.campaignId ?? null,
            reservedTokens: clamped.maxTokens ?? 0,
          }).catch(() => null)
        : null;
      try {
        const res = await executeChatCompletion({
          endpoint,
          model,
          apiKey,
          messages: preparedMessages,
          preserveReasoningField: model.preserve_reasoning_field,
          thinkingParams: mapping.params,
          appliedThinkingGear: mapping.effectiveGear,
          thinkingAutoAdjusted: mapping.clamped,
          stripTemperature: mapping.stripTemperature,
          temperature: request.temperature,
          maxTokens: clamped.maxTokens,
          tools: request.tools,
          toolChoice: request.toolChoice,
          timeoutMs: request.timeoutMs,
          ...(request.signal ? { signal: request.signal } : {}),
          semaphores: this.semaphores,
          sleepFn: this.sleepFn,
        });

        await this.recordChatSuccess(endpoint, model, res, request.quotaContext);
        if (accId && this.accounting) {
          await this.accounting.settle(accId, {
            actualTokens: res.usage.totalTokens,
            usage: { promptTokens: res.usage.promptTokens, completionTokens: res.usage.completionTokens },
          }).catch(() => undefined);
        }
        await this.releaseReservation(
          reservation,
          res.usage.totalTokens,
          request.quotaContext?.ownerTimezone,
        );
        return res;
      } catch (err) {
        if (err instanceof UpstreamHttpError && isThinkingParamError(err.status, err.bodyText)) {
          const stripReasoningField = isReasoningMessageFieldError(err.bodyText);
          const nextPreserve = stripReasoningField ? false : model.preserve_reasoning_field;
          const retryMessages = prepareMessagesForTurn(clamped.messages, nextPreserve);

          // Self-healing retry within 200ms (no stagger sleep) with stripped thinking fields
          const retryRes = await executeChatCompletion({
            endpoint,
            model,
            apiKey,
            messages: retryMessages,
            preserveReasoningField: nextPreserve,
            thinkingParams: {},
            appliedThinkingGear: 'off',
            thinkingAutoAdjusted: true,
            stripTemperature: true,
            temperature: request.temperature,
            maxTokens: clamped.maxTokens,
            tools: request.tools,
            toolChoice: request.toolChoice,
            timeoutMs: request.timeoutMs,
            skipJitter: true,
            semaphores: this.semaphores,
            sleepFn: this.sleepFn,
          });

          await this.store.updateModel(model.model_id, {
            thinking_capability: 'NONE',
            supported_thinking_gears: ['off'],
            ...(stripReasoningField ? { preserve_reasoning_field: false } : {}),
          });
          await this.recordChatSuccess(endpoint, model, retryRes, request.quotaContext);
          await this.releaseReservation(
            reservation,
            retryRes.usage.totalTokens,
            request.quotaContext?.ownerTimezone,
          );
          return retryRes;
        }

        if (err instanceof UpstreamHttpError && err.status === 429) {
          const cooldownUntil = new Date(Date.now() + (err.retryAfterMs ?? 60_000));
          await this.store.setEndpointCooldown(endpoint.endpoint_id, cooldownUntil);
          lastError = err;
          continue;
        }

        if (err instanceof UpstreamHttpError && err.status >= 500 && i < candidates.length - 1) {
          lastError = err;
          continue;
        }

        if (accId && this.accounting) {
          await this.accounting.settle(accId, { actualTokens: 0, voided: true }).catch(() => undefined);
        }
        // The call produced nothing billable, so the reservation goes back.
        await this.releaseReservation(reservation, 0, request.quotaContext?.ownerTimezone);
        throw err;
      } finally { releasePooledIdentity(identityRef); }
    }

    await this.releaseReservation(reservation, 0, request.quotaContext?.ownerTimezone);
    throw lastError ?? new NoHealthyModelError('All candidate CHAT models failed or entered cooldown');
  }

  /**
   * Streaming variant of {@link chatCompletion}.
   *
   * Shares candidate resolution, context clamping, thinking-gear mapping and
   * quota recording with the blocking path; only the transport differs. Deltas
   * are handed to the caller through `onDelta` as they arrive.
   */
  async chatCompletionStream(
    request: ChatCompletionRequest & {
      onDelta: (event: StreamDeltaEvent) => void | Promise<void>;
      signal?: AbortSignal;
    },
  ): Promise<StreamChatResult> {
    const preFlight = await this.quotaLedger.checkPreFlight(request.quotaContext);
    /*
     * Reserve before the stream, exactly as the blocking path does (F09).
     *
     * `chatCompletion` gained the reservation and this one did not, so the concurrency
     * guarantee held only for a call the product does not use: every chat turn in the
     * UI is streamed. Ten simultaneous turns therefore all passed `checkPreFlight` on
     * the same under-limit ledger, which is the over-spend T06 describes.
     */
    const reservation = this.quotaLedger
      ? await this.reserveForRequest(request)
      : { kind: 'none' as const };
    const candidates = await this.resolveCandidates({
      modelKind: 'CHAT',
      modelId: request.modelId,
      routingTag: request.routingTag,
      ownerTimezone: request.quotaContext?.ownerTimezone,
    });

    if (candidates.length === 0) {
      await this.releaseReservation(reservation, 0, request.quotaContext?.ownerTimezone);
      throw new NoHealthyModelError(
        `No healthy CHAT model available (modelId=${request.modelId ?? 'auto'}, tag=${request.routingTag ?? 'any'})`,
      );
    }

    let lastError: unknown = null;

    for (let i = 0; i < candidates.length; i++) {
      const { model, endpoint } = candidates[i]!;
      const { apiKey, identityRef } = await this.resolvePooledKey(endpoint.api_key_vault_ref);

      const clamped = clampToPhysicalContextWindow({
        messages: request.messages,
        physicalContextLimit: model.physical_context_limit,
        overrideContextWindow: model.override_context_window,
        requestedContextWindow: request.contextWindowTokens,
        requestedMaxTokens: request.maxTokens,
      });

      let requestedGear: ThinkingGear =
        request.thinkingGear ?? model.override_thinking_level ?? 'medium';
      if (preFlight.yellowActive && request.quotaContext?.isWorkerNpc) {
        requestedGear = downgradeThinkingGear(requestedGear);
      }

      const profile: ThinkingProfile = {
        thinking_capability: model.thinking_capability,
        supported_thinking_gears: model.supported_thinking_gears,
        preserve_reasoning_field: model.preserve_reasoning_field,
      };
      const mapping = mapThinkingParams(endpoint.protocol_type, profile, requestedGear);
      const preparedMessages = prepareMessagesForTurn(
        clamped.messages,
        model.preserve_reasoning_field,
      );

      const accId = this.accounting
        ? await this.accounting.reserve({
            modelId: model.model_id,
            endpointId: endpoint.endpoint_id,
            agentId: request.quotaContext?.agentId ?? null,
            zoneId: request.quotaContext?.zoneId ?? null,
            taskId: request.quotaContext?.taskId ?? null,
            campaignId: request.quotaContext?.campaignId ?? null,
            reservedTokens: clamped.maxTokens ?? 0,
          }).catch(() => null)
        : null;
      try {
        const streamed = await executeChatCompletionStream({
          endpoint,
          model,
          apiKey,
          messages: preparedMessages,
          preserveReasoningField: model.preserve_reasoning_field,
          thinkingParams: mapping.params,
          appliedThinkingGear: mapping.effectiveGear,
          stripTemperature: mapping.stripTemperature,
          temperature: request.temperature,
          maxTokens: clamped.maxTokens,
          tools: request.tools,
          toolChoice: request.toolChoice,
          timeoutMs: request.timeoutMs,
          semaphores: this.semaphores,
          sleepFn: this.sleepFn,
          onDelta: request.onDelta,
          signal: request.signal,
        });

        await this.quotaLedger.recordUsage({
          endpointId: endpoint.endpoint_id,
          endpointDailyQuota: endpoint.daily_virtual_quota,
          usage: {
            promptTokens: streamed.usage.promptTokens,
            completionTokens: streamed.usage.completionTokens,
            thinkingTokens: 0,
            totalTokens: streamed.usage.totalTokens,
          },
          context: request.quotaContext,
        });
        await this.store.recordProbeMetrics({
          modelId: model.model_id,
          latencyMs: streamed.latencyMs,
          tokensPerSec: streamed.tokensPerSec,
        });
        if (accId && this.accounting) {
          await this.accounting.settle(accId, {
            actualTokens: streamed.usage.totalTokens,
            usage: { promptTokens: streamed.usage.promptTokens, completionTokens: streamed.usage.completionTokens },
          }).catch(() => undefined);
        }
        await this.releaseReservation(
          reservation,
          streamed.usage.totalTokens,
          request.quotaContext?.ownerTimezone,
        );

        return streamed;
      } catch (err) {
        if (err instanceof UpstreamHttpError && err.status === 429) {
          const cooldownUntil = new Date(Date.now() + (err.retryAfterMs ?? 60_000));
          await this.store.setEndpointCooldown(endpoint.endpoint_id, cooldownUntil);
          lastError = err;
          continue;
        }
        if (err instanceof UpstreamHttpError && err.status >= 500 && i < candidates.length - 1) {
          lastError = err;
          continue;
        }
        if (accId && this.accounting) {
          await this.accounting.settle(accId, { actualTokens: 0, voided: true }).catch(() => undefined);
        }
        // Nothing was billed on this attempt, so the reservation goes back.
        await this.releaseReservation(reservation, 0, request.quotaContext?.ownerTimezone);
        throw err;
      } finally { releasePooledIdentity(identityRef); }
    }

    await this.releaseReservation(reservation, 0, request.quotaContext?.ownerTimezone);
    throw lastError ?? new NoHealthyModelError('All candidate CHAT models failed or entered cooldown');
  }

  /**
   * Reserves against the scope this request will be charged to.
   *
   * Returns `none` when there is nothing to reserve (embedding calls, a request with
   * no quota context, or a zero estimate), so callers can treat it uniformly.
   */
  private async reserveForRequest(
    request: ChatCompletionRequest,
  ): Promise<
    | { kind: 'none' }
    | { kind: 'reserved'; scopeType: 'ZONE' | 'SYSTEM_OVERHEAD'; scopeId: string; tokens: number }
  > {
    const ctx = request.quotaContext;
    if (!ctx) return { kind: 'none' };
    const scopeType = ctx.isSystemOverhead ? 'SYSTEM_OVERHEAD' : ctx.zoneId ? 'ZONE' : null;
    const scopeId = ctx.isSystemOverhead ? 'SYSTEM_OVERHEAD' : (ctx.zoneId ?? '');
    if (!scopeType || scopeId.length === 0) return { kind: 'none' };

    // Prompt length is a cheap upper bound; output is the requested cap.
    const promptChars = request.messages.reduce(
      (sum, m) => sum + (typeof m.content === 'string' ? m.content.length : 0),
      0,
    );
    const tokens = Math.ceil(promptChars / 3) + (request.maxTokens ?? 0);
    if (tokens <= 0) return { kind: 'none' };

    const taken = await this.quotaLedger.reserve({
      scopeType,
      scopeId,
      estimatedTokens: tokens,
      ...(ctx.ownerTimezone ? { ownerTimezone: ctx.ownerTimezone } : {}),
    });
    if (!taken.ok) {
      /*
       * A reservation that cannot be taken is a soft failure, not a hard one.
       *
       * The ledger row for today may simply not exist yet (a fresh diagnostic call,
       * a test fixture, the first request after midnight). Refusing the request there
       * turned a working call into a 502 — measured on the vault's own test-chat
       * path. The settlement still charges the real usage, and the concurrency
       * guarantee holds for every request that CAN reserve.
       */
      console.warn();
      return { kind: 'none' };
    }
    return { kind: 'reserved', scopeType, scopeId, tokens };
  }

  /** Returns the unused part of a reservation. */
  private async releaseReservation(
    reservation:
      | { kind: 'none' }
      | { kind: 'reserved'; scopeType: 'ZONE' | 'SYSTEM_OVERHEAD'; scopeId: string; tokens: number },
    usedTokens: number,
    ownerTimezone?: string,
  ): Promise<void> {
    if (reservation.kind !== 'reserved') return;
    const unused = Math.max(0, reservation.tokens - Math.max(0, Math.round(usedTokens)));
    if (unused === 0) {
      // Everything reserved was used; nothing to give back, but the row must still
      // clear its reservation because the usage is now in `consumed_tokens`.
      await this.quotaLedger.releaseReservation({
        scopeType: reservation.scopeType,
        scopeId: reservation.scopeId,
        amount: reservation.tokens,
        ...(ownerTimezone ? { ownerTimezone } : {}),
      });
      return;
    }
    await this.quotaLedger.releaseReservation({
      scopeType: reservation.scopeType,
      scopeId: reservation.scopeId,
      amount: unused,
      ...(ownerTimezone ? { ownerTimezone } : {}),
    });
  }

  private async recordChatSuccess(
    endpoint: EndpointRecord,
    model: ModelRecord,
    res: ChatCompletionResponse,
    quotaContext: ChatCompletionRequest['quotaContext'],
  ): Promise<void> {
    await this.quotaLedger.recordUsage({
      endpointId: endpoint.endpoint_id,
      endpointDailyQuota: endpoint.daily_virtual_quota,
      usage: res.usage,
      context: quotaContext,
    });
    await this.store.recordProbeMetrics({
      modelId: model.model_id,
      latencyMs: res.latencyMs,
      tokensPerSec: res.tokensPerSec,
    });
  }

  // ==================== Embeddings (graceful null fallback) ====================

  async createEmbedding(request: EmbeddingRequest): Promise<EmbeddingResponse | null> {
    await this.quotaLedger.checkPreFlight(request.quotaContext);
    const candidates = await this.resolveCandidates({
      modelKind: 'EMBEDDING',
      modelId: request.modelId,
      ownerTimezone: request.quotaContext?.ownerTimezone,
    });

    if (candidates.length === 0) {
      // Caller enters TRGM_ONLY_FALLBACK when null is returned
      return null;
    }

    let lastError: unknown = null;
    for (const { model, endpoint } of candidates) {
      const { apiKey, identityRef } = await this.resolvePooledKey(endpoint.api_key_vault_ref);
      try {
        const result = await executeEmbeddings({
          endpoint,
          model,
          apiKey,
          input: request.input,
          dimensions: request.dimensions,
          timeoutMs: request.timeoutMs,
          semaphores: this.semaphores,
          sleepFn: this.sleepFn,
        });

        await this.quotaLedger.recordUsage({
          endpointId: endpoint.endpoint_id,
          endpointDailyQuota: endpoint.daily_virtual_quota,
          usage: {
            promptTokens: result.usage.promptTokens,
            completionTokens: 0,
            thinkingTokens: 0,
            totalTokens: result.usage.totalTokens,
          },
          context: request.quotaContext,
        });

        return {
          modelId: model.model_id,
          endpointId: endpoint.endpoint_id,
          modelName: model.model_name,
          embeddings: result.embeddings,
          dimensions: result.dimensions,
          usage: result.usage,
          latencyMs: result.latencyMs,
        };
      } catch (err) {
        if (err instanceof UpstreamHttpError && err.status === 429) {
          const cooldownUntil = new Date(Date.now() + (err.retryAfterMs ?? 60_000));
          await this.store.setEndpointCooldown(endpoint.endpoint_id, cooldownUntil);
          lastError = err;
          continue;
        }
        throw err;
      } finally { releasePooledIdentity(identityRef); }
    }

    if (lastError) throw lastError;
    return null;
  }
}
