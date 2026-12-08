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

export interface ModelRouterOptions {
  pool: Pool;
  getSecret: SecretProviderPort;
  quotaLedger?: QuotaLedgerService;
  ownerTimezone?: string;
  sleepFn?: SleepFn;
}

export class ModelRouter {
  readonly pool: Pool;
  readonly store: ModelRouterStore;
  readonly quotaLedger: QuotaLedgerService;
  readonly semaphores = new EndpointSemaphorePool();
  private readonly getSecret: SecretProviderPort;
  private readonly sleepFn?: SleepFn;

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
    const apiKey = await this.getSecret(endpoint.api_key_vault_ref);
    const models = await executeListModels({
      endpoint,
      apiKey,
      timeoutMs,
      semaphores: this.semaphores,
    });
    await this.store.updateModelsCache(endpointId, models);
    return models;
  }

  async probeModel(modelId: string, timeoutMs?: number): Promise<ProbeResult> {
    const model = await this.store.getModel(modelId);
    if (!model) throw new Error(`Model not found: ${modelId}`);
    const endpoint = await this.store.getEndpoint(model.endpoint_id);
    if (!endpoint) throw new Error(`Endpoint not found: ${model.endpoint_id}`);
    const apiKey = await this.getSecret(endpoint.api_key_vault_ref);
    const result = await executeToolProbe({
      endpoint,
      model,
      apiKey,
      timeoutMs,
      semaphores: this.semaphores,
    });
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
      const apiKey = await this.getSecret(endpoint.api_key_vault_ref);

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

        throw err;
      }
    }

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
      const apiKey = await this.getSecret(endpoint.api_key_vault_ref);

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
        throw err;
      }
    }

    throw lastError ?? new NoHealthyModelError('All candidate CHAT models failed or entered cooldown');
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
      const apiKey = await this.getSecret(endpoint.api_key_vault_ref);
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
      }
    }

    if (lastError) throw lastError;
    return null;
  }
}
