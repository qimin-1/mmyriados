import type { ThinkingGear } from '@ai-town/shared-types';
import {
  buildAuthHeaders,
  buildChatRequest,
  resolveProtocolUrl,
} from './protocol-codecs.js';
import { parseChatResponse, parseModelsListResponse } from './protocol-parsers.js';
import type {
  ChatCompletionResponse,
  ChatMessage,
  EndpointRecord,
  ModelRecord,
  ProbeResult,
  ToolChoice,
  ToolDefinition,
  UpstreamModelInfo,
} from './types.js';

export class UpstreamHttpError extends Error {
  readonly status: number;
  readonly bodyText: string;
  readonly retryAfterMs: number | null;
  readonly endpointId: string;

  constructor(params: {
    endpointId: string;
    status: number;
    bodyText: string;
    retryAfterMs?: number | null;
  }) {
    super(`Upstream HTTP ${params.status} from endpoint ${params.endpointId}: ${params.bodyText.slice(0, 300)}`);
    this.name = 'UpstreamHttpError';
    this.endpointId = params.endpointId;
    this.status = params.status;
    this.bodyText = params.bodyText;
    this.retryAfterMs = params.retryAfterMs ?? null;
  }
}

interface SemaphoreState {
  active: number;
  limit: number;
  queue: Array<() => void>;
}

/**
 * Per-endpoint concurrency semaphore (default 5 concurrent requests per API key).
 */
export class EndpointSemaphorePool {
  private readonly pools = new Map<string, SemaphoreState>();

  async acquire(endpointId: string, limit = 5): Promise<() => void> {
    const effectiveLimit = Math.max(1, limit);
    let state = this.pools.get(endpointId);
    if (!state) {
      state = { active: 0, limit: effectiveLimit, queue: [] };
      this.pools.set(endpointId, state);
    } else {
      state.limit = effectiveLimit;
    }

    if (state.active < state.limit) {
      state.active += 1;
      return () => this.release(endpointId);
    }

    await new Promise<void>((resolve) => {
      state!.queue.push(resolve);
    });
    state.active += 1;
    return () => this.release(endpointId);
  }

  private release(endpointId: string): void {
    const state = this.pools.get(endpointId);
    if (!state) return;
    state.active = Math.max(0, state.active - 1);
    if (state.active < state.limit && state.queue.length > 0) {
      const next = state.queue.shift();
      next?.();
    }
  }

  getActiveCount(endpointId: string): number {
    return this.pools.get(endpointId)?.active ?? 0;
  }
}

export type SleepFn = (ms: number) => Promise<void>;

export const defaultSleep: SleepFn = (ms) =>
  ms <= 0 ? Promise.resolve() : new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Computes 300~1500ms stagger jitter when stagger_jitter_ms > 0.
 * Passing 0 disables stagger sleep for deterministic fast unit tests.
 */
export function computeStaggerJitterMs(configuredMaxMs: number): number {
  if (configuredMaxMs <= 0) return 0;
  const minMs = 300;
  const maxMs = Math.max(minMs, Math.min(1500, configuredMaxMs));
  return Math.floor(minMs + Math.random() * (maxMs - minMs + 1));
}

export function parseRetryAfterMs(
  retryAfterHeader: string | null,
  defaultCooldownMs = 60_000,
): number {
  if (!retryAfterHeader) return defaultCooldownMs;
  const asSeconds = Number(retryAfterHeader.trim());
  if (Number.isFinite(asSeconds) && asSeconds >= 0) {
    return Math.max(1000, Math.round(asSeconds * 1000));
  }
  const parsedDate = Date.parse(retryAfterHeader);
  if (Number.isFinite(parsedDate)) {
    return Math.max(1000, parsedDate - Date.now());
  }
  return defaultCooldownMs;
}

async function fetchJsonWithTimeout(params: {
  endpointId: string;
  url: string;
  method: 'GET' | 'POST';
  headers: Record<string, string>;
  body?: unknown;
  timeoutMs: number;
  signal?: AbortSignal;
}): Promise<Record<string, unknown>> {
  // The caller's signal (owner hit abort) and the request timeout both have to
  // be able to end this fetch. `AbortSignal.any` keeps whichever fires first.
  const timeout = AbortSignal.timeout(params.timeoutMs);
  const response = await fetch(params.url, {
    method: params.method,
    headers: params.headers,
    body: params.body !== undefined ? JSON.stringify(params.body) : undefined,
    signal: params.signal ? AbortSignal.any([timeout, params.signal]) : timeout,
  });

  const bodyText = await response.text();
  if (!response.ok) {
    /*
     * A 400 from the upstream says nothing about *why*, and the request body is the
     * only place the reason lives — a field this model rejects, a shape it wants
     * differently. The shape is logged (keys and small values, never the prompt) so a
     * provider-specific rejection is diagnosable without a packet capture.
     */
    if (response.status === 400 && params.body !== undefined) {
      const shape = Object.fromEntries(
        Object.entries(params.body as Record<string, unknown>).map(([k, v]) => [
          k,
          k === 'messages'
            ? `[${String(Array.isArray(v) ? v.length : 0)} msgs]`
            : k === 'tools'
              ? `[${String(Array.isArray(v) ? v.length : 0)} tools]`
              : JSON.stringify(v).slice(0, 60),
        ]),
      );
      console.error('[upstream-400] request shape: ' + JSON.stringify(shape));
      /*
       * Per-field sizes plus the tool entries verbatim.
       *
       * A provider rejecting one malformed tool declaration cannot be diagnosed from
       * a truncated dump: the interesting part is past the prompt. The prompt is
       * reduced to its length and each tool is written compactly, so the whole
       * diagnosis fits in a few hundred bytes.
       */
      try {
        const b = params.body as Record<string, unknown>;
        const sizes = Object.entries(b).map(([k, v]) => {
          const text = typeof v === 'string' ? v : JSON.stringify(v);
          return `${k}=${String(text?.length ?? 0)}`;
        });
        console.error('[upstream-400] field sizes: ' + sizes.join(' '));
        if (Array.isArray(b['tools'])) {
          console.error(
            '[upstream-400] tools: ' +
              JSON.stringify(
                (b['tools'] as Array<Record<string, unknown>>).map((t) => {
                  const fn = t['function'] as Record<string, unknown> | undefined;
                  return { type: t['type'], name: fn?.['name'], hasParams: fn?.['parameters'] !== undefined };
                }),
              ),
          );
        }
      } catch {
        /* a body that cannot be stringified is reported by the shape above */
      }
    }
    const retryAfterMs =
      response.status === 429
        ? parseRetryAfterMs(response.headers.get('retry-after'))
        : null;
    throw new UpstreamHttpError({
      endpointId: params.endpointId,
      status: response.status,
      bodyText,
      retryAfterMs,
    });
  }

  try {
    return JSON.parse(bodyText) as Record<string, unknown>;
  } catch {
    throw new UpstreamHttpError({
      endpointId: params.endpointId,
      status: 502,
      bodyText: `Invalid JSON response from upstream: ${bodyText.slice(0, 200)}`,
    });
  }
}

export async function executeChatCompletion(params: {
  endpoint: EndpointRecord;
  model: ModelRecord;
  apiKey: string;
  messages: readonly ChatMessage[];
  preserveReasoningField: boolean;
  thinkingParams: Record<string, unknown>;
  appliedThinkingGear: ThinkingGear;
  thinkingAutoAdjusted: boolean;
  stripTemperature: boolean;
  temperature?: number;
  maxTokens?: number;
  tools?: readonly ToolDefinition[];
  toolChoice?: ToolChoice;
  timeoutMs?: number;
  skipJitter?: boolean;
  /** Owner-initiated cancellation; ends the HTTP request early. */
  signal?: AbortSignal;
  semaphores: EndpointSemaphorePool;
  sleepFn?: SleepFn;
}): Promise<ChatCompletionResponse> {
  const sleep = params.sleepFn ?? defaultSleep;
  const jitterMs = params.skipJitter ? 0 : computeStaggerJitterMs(params.endpoint.stagger_jitter_ms);
  if (jitterMs > 0) {
    await sleep(jitterMs);
  }

  const release = await params.semaphores.acquire(
    params.endpoint.endpoint_id,
    params.endpoint.max_concurrency,
  );
  const startedAt = Date.now();
  try {
    const built = buildChatRequest({
      protocol: params.endpoint.protocol_type,
      modelName: params.model.model_name,
      apiKey: params.apiKey,
      messages: params.messages,
      preserveReasoningField: params.preserveReasoningField,
      thinkingParams: params.thinkingParams,
      stripTemperature: params.stripTemperature,
      temperature: params.temperature,
      maxTokens: params.maxTokens,
      tools: params.tools,
      toolChoice: params.toolChoice,
    });
    const url = resolveProtocolUrl(
      params.endpoint.base_url,
      params.endpoint.protocol_type,
      built.path,
    );
    const raw = await fetchJsonWithTimeout({
      endpointId: params.endpoint.endpoint_id,
      url,
      method: 'POST',
      headers: built.headers,
      body: built.body,
      timeoutMs: params.timeoutMs ?? 60_000,
      ...(params.signal ? { signal: params.signal } : {}),
    });
    const parsed = parseChatResponse(params.endpoint.protocol_type, raw);
    const latencyMs = Math.max(1, Date.now() - startedAt);
    const tokensPerSec =
      parsed.usage.completionTokens > 0
        ? Number(((parsed.usage.completionTokens / latencyMs) * 1000).toFixed(2))
        : null;

    return {
      id: parsed.id,
      modelId: params.model.model_id,
      endpointId: params.endpoint.endpoint_id,
      modelName: params.model.model_name,
      protocol: params.endpoint.protocol_type,
      message: parsed.message,
      finishReason: parsed.finishReason,
      usage: parsed.usage,
      latencyMs,
      tokensPerSec,
      appliedThinkingGear: params.appliedThinkingGear,
      thinkingAutoAdjusted: params.thinkingAutoAdjusted,
    };
  } finally {
    release();
  }
}

export async function executeListModels(params: {
  endpoint: EndpointRecord;
  apiKey: string;
  timeoutMs?: number;
  semaphores: EndpointSemaphorePool;
}): Promise<UpstreamModelInfo[]> {
  const release = await params.semaphores.acquire(
    params.endpoint.endpoint_id,
    params.endpoint.max_concurrency,
  );
  try {
    const headers = buildAuthHeaders(params.endpoint.protocol_type, params.apiKey);
    const url = resolveProtocolUrl(
      params.endpoint.base_url,
      params.endpoint.protocol_type,
      '/models',
    );
    const raw = await fetchJsonWithTimeout({
      endpointId: params.endpoint.endpoint_id,
      url,
      method: 'GET',
      headers,
      timeoutMs: params.timeoutMs ?? 15_000,
    });
    return parseModelsListResponse(params.endpoint.protocol_type, raw).filter((m) => m.id.length > 0);
  } finally {
    release();
  }
}

export async function executeEmbeddings(params: {
  endpoint: EndpointRecord;
  model: ModelRecord;
  apiKey: string;
  input: string | string[];
  dimensions?: number;
  timeoutMs?: number;
  skipJitter?: boolean;
  semaphores: EndpointSemaphorePool;
  sleepFn?: SleepFn;
}): Promise<{
  embeddings: number[][];
  dimensions: number;
  usage: { promptTokens: number; totalTokens: number };
  latencyMs: number;
}> {
  if (params.endpoint.protocol_type === 'ANTHROPIC') {
    throw new Error('ANTHROPIC protocol does not support native embeddings');
  }
  const sleep = params.sleepFn ?? defaultSleep;
  const jitterMs = params.skipJitter ? 0 : computeStaggerJitterMs(params.endpoint.stagger_jitter_ms);
  if (jitterMs > 0) await sleep(jitterMs);

  const release = await params.semaphores.acquire(
    params.endpoint.endpoint_id,
    params.endpoint.max_concurrency,
  );
  const startedAt = Date.now();
  try {
    const headers = buildAuthHeaders(params.endpoint.protocol_type, params.apiKey);
    const inputs = Array.isArray(params.input) ? params.input : [params.input];

    if (params.endpoint.protocol_type === 'GEMINI') {
      const cleanModel = params.model.model_name.replace(/^models\//, '');
      const url = resolveProtocolUrl(
        params.endpoint.base_url,
        'GEMINI',
        `/models/${encodeURIComponent(cleanModel)}:batchEmbedContents`,
      );
      const raw = await fetchJsonWithTimeout({
        endpointId: params.endpoint.endpoint_id,
        url,
        method: 'POST',
        headers,
        body: {
          requests: inputs.map((text) => ({
            model: `models/${cleanModel}`,
            content: { parts: [{ text }] },
            ...(params.dimensions ? { outputDimensionality: params.dimensions } : {}),
          })),
        },
        timeoutMs: params.timeoutMs ?? 20_000,
      });
      const list = (raw.embeddings as Array<{ values?: number[] }> | undefined) ?? [];
      const embeddings = list.map((item) => item.values ?? []);
      const dim = embeddings[0]?.length ?? params.dimensions ?? params.model.embedding_dim ?? 0;
      return {
        embeddings,
        dimensions: dim,
        usage: { promptTokens: 0, totalTokens: 0 },
        latencyMs: Math.max(1, Date.now() - startedAt),
      };
    }

    const url = resolveProtocolUrl(
      params.endpoint.base_url,
      params.endpoint.protocol_type,
      '/embeddings',
    );
    const body: Record<string, unknown> = {
      model: params.model.model_name,
      input: params.input,
    };
    /*
     * Only send `dimensions` when the caller explicitly asks to truncate.
     *
     * `model.embedding_dim` records the dimensionality the model *returns*; it
     * is not a selectable knob. Most providers (bge-m3 among them) have a fixed
     * output size and reject the field outright with a 400 "parameter is
     * invalid", so echoing the stored dimension back made every embedding call
     * fail against an otherwise healthy model. Only the caller's own request to
     * reshape the vector is forwarded.
     */
    if (params.dimensions) {
      body.dimensions = params.dimensions;
    }
    const raw = await fetchJsonWithTimeout({
      endpointId: params.endpoint.endpoint_id,
      url,
      method: 'POST',
      headers,
      body,
      timeoutMs: params.timeoutMs ?? 20_000,
    });
    const data = (raw.data as Array<{ embedding?: number[]; index?: number }> | undefined) ?? [];
    const sorted = [...data].sort((a, b) => (a.index ?? 0) - (b.index ?? 0));
    const embeddings = sorted.map((d) => d.embedding ?? []);
    const usageRaw = (raw.usage as Record<string, unknown> | undefined) ?? {};
    const promptTokens = Number(usageRaw.prompt_tokens ?? 0);
    const totalTokens = Number(usageRaw.total_tokens ?? promptTokens);
    const dim = embeddings[0]?.length ?? params.dimensions ?? params.model.embedding_dim ?? 0;
    return {
      embeddings,
      dimensions: dim,
      usage: { promptTokens, totalTokens },
      latencyMs: Math.max(1, Date.now() - startedAt),
    };
  } finally {
    release();
  }
}

export async function executeToolProbe(params: {
  endpoint: EndpointRecord;
  model: ModelRecord;
  apiKey: string;
  timeoutMs?: number;
  semaphores: EndpointSemaphorePool;
}): Promise<ProbeResult> {
  const probeTool: ToolDefinition = {
    type: 'function',
    function: {
      name: 'ping_probe',
      description: 'Health check ping probe tool',
      parameters: {
        type: 'object',
        properties: {
          nonce: { type: 'string' },
        },
        required: ['nonce'],
      },
    },
  };

  const startedAt = Date.now();
  try {
    const res = await executeChatCompletion({
      endpoint: params.endpoint,
      model: params.model,
      apiKey: params.apiKey,
      messages: [
        {
          role: 'user',
          content: 'Call ping_probe with nonce="ok".',
        },
      ],
      preserveReasoningField: false,
      thinkingParams: {},
      appliedThinkingGear: 'off',
      thinkingAutoAdjusted: false,
      stripTemperature: false,
      temperature: 0,
      maxTokens: 64,
      tools: [probeTool],
      toolChoice: { type: 'function', function: { name: 'ping_probe' } },
      timeoutMs: params.timeoutMs ?? 20_000,
      skipJitter: true,
      semaphores: params.semaphores,
    });

    const supportsToolCalling = Boolean(
      res.message.tool_calls?.some((tc) => tc.function.name === 'ping_probe'),
    );
    return {
      modelId: params.model.model_id,
      ok: true,
      latencyMs: res.latencyMs,
      tokensPerSec: res.tokensPerSec,
      supportsToolCalling,
    };
  } catch (err) {
    return {
      modelId: params.model.model_id,
      ok: false,
      latencyMs: Math.max(1, Date.now() - startedAt),
      tokensPerSec: null,
      supportsToolCalling: false,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}
