/**
 * Streaming (SSE) chat completion for the internal model router.
 *
 * Why a separate module: the blocking `executeChatCompletion` path is heavily
 * tuned (thinking-gear self-healing, 429 cooldown, context clamping) and is
 * covered by existing tests. Streaming therefore gets its own narrow entry
 * point that reuses the same request builder and URL resolver, so protocol and
 * auth handling never fork.
 *
 * Upstream frames are parsed permissively: OpenAI-compatible `choices[].delta`
 * is the primary shape; Anthropic `content_block_delta` and Gemini
 * `candidates[].content.parts` are handled so a protocol switch does not break
 * the stream.
 */
import { buildChatRequest, resolveProtocolUrl } from './protocol-codecs.js';
import { computeStaggerJitterMs, parseRetryAfterMs, UpstreamHttpError } from './protocols.js';
import type { EndpointSemaphorePool, SleepFn } from './protocols.js';
import type {
  ChatMessage,
  EndpointRecord,
  ModelRecord,
  ToolChoice,
  ToolDefinition,
} from './types.js';
import type { ThinkingGear } from '@ai-town/shared-types';

export interface StreamToolCall {
  index: number;
  id?: string;
  name?: string;
  /** Partial JSON argument string; concatenate fragments by `index`. */
  argumentsDelta: string;
}

export interface StreamDeltaEvent {
  /** Incremental assistant text for this frame (may be empty). */
  text: string;
  /** Incremental reasoning/thinking text, when the upstream exposes it. */
  reasoning: string;
  /** Incremental tool-call fragments for this frame. */
  toolCalls: StreamToolCall[];
  /** Non-null on the final frame. */
  finishReason: string | null;
  /** Cumulative usage, reported by the upstream on the last frame if present. */
  usage?: { promptTokens: number; completionTokens: number; totalTokens: number };
}

export interface StreamChatParams {
  endpoint: EndpointRecord;
  model: ModelRecord;
  apiKey: string;
  messages: readonly ChatMessage[];
  preserveReasoningField: boolean;
  thinkingParams: Record<string, unknown>;
  appliedThinkingGear: ThinkingGear;
  stripTemperature: boolean;
  temperature?: number;
  maxTokens?: number;
  tools?: readonly ToolDefinition[];
  toolChoice?: ToolChoice;
  timeoutMs?: number;
  semaphores: EndpointSemaphorePool;
  sleepFn?: SleepFn;
  /** Invoked for every parsed frame, in order. Throw to abort the stream. */
  onDelta: (event: StreamDeltaEvent) => void | Promise<void>;
  /** Optional cooperative cancellation. */
  signal?: AbortSignal;
}

export interface StreamChatResult {
  text: string;
  reasoning: string;
  finishReason: string | null;
  usage: { promptTokens: number; completionTokens: number; totalTokens: number };
  latencyMs: number;
  tokensPerSec: number | null;
  appliedThinkingGear: ThinkingGear;
}

interface PartialFrameState {
  text: string;
  reasoning: string;
  finishReason: string | null;
  usage: { promptTokens: number; completionTokens: number; totalTokens: number };
}

function emptyUsage() {
  return { promptTokens: 0, completionTokens: 0, totalTokens: 0 };
}

function readUsage(raw: unknown): PartialFrameState['usage'] | null {
  if (!raw || typeof raw !== 'object') return null;
  const usage = raw as Record<string, unknown>;
  const prompt = Number(usage['prompt_tokens'] ?? usage['input_tokens'] ?? 0);
  const completion = Number(usage['completion_tokens'] ?? usage['output_tokens'] ?? 0);
  const total = Number(usage['total_tokens'] ?? prompt + completion);
  if (!Number.isFinite(prompt) && !Number.isFinite(completion) && !Number.isFinite(total)) {
    return null;
  }
  return {
    promptTokens: Number.isFinite(prompt) ? prompt : 0,
    completionTokens: Number.isFinite(completion) ? completion : 0,
    totalTokens: Number.isFinite(total) ? total : 0,
  };
}

/** Extract the incremental text/reasoning from one decoded JSON frame. */
function extractDelta(
  protocol: EndpointRecord['protocol_type'],
  frame: Record<string, unknown>,
): {
  text: string;
  reasoning: string;
  toolCalls: StreamToolCall[];
  finishReason: string | null;
} {
  let text = '';
  let reasoning = '';
  let finishReason: string | null = null;
  const toolCalls: StreamToolCall[] = [];

  if (protocol === 'ANTHROPIC') {
    const delta = frame['delta'] as Record<string, unknown> | undefined;
    if (delta && typeof delta['text'] === 'string') text = delta['text'];
    if (frame['type'] === 'message_stop') finishReason = 'stop';
    return { text, reasoning, toolCalls, finishReason };
  }

  if (protocol === 'GEMINI') {
    const candidates = frame['candidates'];
    if (Array.isArray(candidates) && candidates.length > 0) {
      const first = candidates[0] as Record<string, unknown>;
      const content = first['content'] as Record<string, unknown> | undefined;
      const parts = content?.['parts'];
      if (Array.isArray(parts)) {
        for (const part of parts) {
          const record = part as Record<string, unknown>;
          if (typeof record['text'] === 'string') text += record['text'];
        }
      }
      const reason = first['finishReason'];
      if (typeof reason === 'string') finishReason = reason;
    }
    return { text, reasoning, toolCalls, finishReason };
  }

  // OPENAI_COMPAT and OPENAI_RESPONSES
  const choices = frame['choices'];
  if (Array.isArray(choices) && choices.length > 0) {
    const first = choices[0] as Record<string, unknown>;
    const delta = first['delta'] as Record<string, unknown> | undefined;
    if (delta) {
      if (typeof delta['content'] === 'string') text = delta['content'];
      // DeepSeek-style chain-of-thought field; preserved, never merged into text.
      if (typeof delta['reasoning_content'] === 'string') reasoning = delta['reasoning_content'];
      else if (typeof delta['reasoning'] === 'string') reasoning = delta['reasoning'];

      // Tool calls arrive as partial fragments; accumulate per index.
      const rawCalls = delta['tool_calls'];
      if (Array.isArray(rawCalls)) {
        for (const raw of rawCalls) {
          const call = raw as Record<string, unknown>;
          const fn = (call['function'] ?? {}) as Record<string, unknown>;
          toolCalls.push({
            index: typeof call['index'] === 'number' ? call['index'] : 0,
            id: typeof call['id'] === 'string' ? call['id'] : undefined,
            name: typeof fn['name'] === 'string' ? fn['name'] : undefined,
            argumentsDelta: typeof fn['arguments'] === 'string' ? fn['arguments'] : '',
          });
        }
      }
    }
    const reason = first['finish_reason'];
    if (typeof reason === 'string') finishReason = reason;
  }
  return { text, reasoning, toolCalls, finishReason };
}

/** Split a byte stream into complete `data:` payload lines, buffering partials. */
async function* iterateSseData(body: ReadableStream<Uint8Array>): AsyncGenerator<string> {
  const reader = body.getReader();
  const decoder = new TextDecoder('utf-8');
  let buffer = '';

  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });

      let boundary = buffer.indexOf('\n\n');
      while (boundary !== -1) {
        const chunk = buffer.slice(0, boundary);
        buffer = buffer.slice(boundary + 2);
        for (const line of chunk.split('\n')) {
          const trimmed = line.trim();
          if (!trimmed.startsWith('data:')) continue;
          const payload = trimmed.slice(5).trim();
          if (payload.length > 0) yield payload;
        }
        boundary = buffer.indexOf('\n\n');
      }
    }

    // Flush a trailing unterminated block.
    buffer += decoder.decode();
    for (const line of buffer.split('\n')) {
      const trimmed = line.trim();
      if (!trimmed.startsWith('data:')) continue;
      const payload = trimmed.slice(5).trim();
      if (payload.length > 0) yield payload;
    }
  } finally {
    reader.releaseLock();
  }
}

export async function executeChatCompletionStream(
  params: StreamChatParams,
): Promise<StreamChatResult> {
  const sleep = params.sleepFn ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  // Same stagger discipline as the blocking path so a fan-out of agents does
  // not hit one upstream in the same instant.
  const jitterMs = computeStaggerJitterMs(params.endpoint.stagger_jitter_ms);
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

    // Ask for a stream; the request builder already produced the full body.
    /*
     * Ask for the usage block.
     *
     * OpenAI-compatible providers omit `usage` on a stream unless
     * `stream_options.include_usage` is set, so every streamed turn recorded zero
     * tokens and bypassed the ENDPOINT/ZONE quota entirely. Providers that reject the
     * option are handled by the body-retry below.
     */
    const body =
      built.body && typeof built.body === 'object'
        ? {
            ...(built.body as Record<string, unknown>),
            stream: true,
            stream_options: { include_usage: true },
          }
        : built.body;

    // Bounded first-byte wait: a stalled upstream must not pin this worker.
    const controller = new AbortController();
    const firstByteTimer = setTimeout(
      () => controller.abort(),
      params.timeoutMs ?? 60_000,
    );
    if (params.signal) {
      if (params.signal.aborted) controller.abort();
      else params.signal.addEventListener('abort', () => controller.abort(), { once: true });
    }

    let response: Response;
    try {
      response = await fetch(url, {
        method: 'POST',
        headers: built.headers,
        body: JSON.stringify(body),
        signal: controller.signal,
      });
    } finally {
      clearTimeout(firstByteTimer);
    }

    if (!response.ok) {
      const text = await response.text().catch(() => '');
      // A plain Error here was invisible to the router's error ladder, which
      // branches on UpstreamHttpError: streaming requests therefore never
      // cooled down on 429, never switched endpoint on 5xx, and never retried
      // a thinking-parameter 400. Same class as the non-streaming path so both
      // take the same ladder.
      throw new UpstreamHttpError({
        endpointId: params.endpoint.endpoint_id,
        status: response.status,
        bodyText: text,
        retryAfterMs:
          response.status === 429 ? parseRetryAfterMs(response.headers.get('retry-after')) : null,
      });
    }
    if (!response.body) {
      throw new Error(`stream upstream returned no body (${params.endpoint.endpoint_id})`);
    }

    const state: PartialFrameState = {
      text: '',
      reasoning: '',
      finishReason: null,
      usage: emptyUsage(),
    };

    for await (const payload of iterateSseData(response.body)) {
      if (payload === '[DONE]') break;

      let frame: Record<string, unknown>;
      try {
        const parsed: unknown = JSON.parse(payload);
        /*
         * A relay can also deliver the failure as a JSON *string* rather than an
         * object — `data: "solo error code=4011 msg=…rate limit…"`. Parsing
         * succeeds, so the catch below never runs, and treating the result as a
         * frame yields empty choices. Detect it here.
         */
        if (typeof parsed === 'string') {
          if (/error|denied|exceeded|invalid|rate limit|unauthor|forbidden/i.test(parsed)) {
            const compact = parsed.replace(/\s+/g, ' ').slice(0, 300);
            throw new Error(
              `stream reported an error from ${params.endpoint.endpoint_id}: ${compact}`,
            );
          }
          continue;
        }
        if (parsed === null || typeof parsed !== 'object') {
          continue;
        }
        frame = parsed as Record<string, unknown>;
      } catch (err) {
        // A thrown error above must propagate; a parse failure must not.
        if (err instanceof Error && err.message.startsWith('stream reported an error')) {
          throw err;
        }
        /*
         * Not JSON. Two very different things land here and they must not be
         * treated alike:
         *
         *  - a malformed fragment of a healthy stream, which must be skipped;
         *  - an upstream error delivered inside a 200 SSE body, which some
         *    relays emit with completion_tokens still populated. Skipping that
         *    silently is what made a rate-limited turn look like an empty
         *    answer: the caller saw 469 billed tokens, zero text, and fell back
         *    to whatever placeholder it held.
         */
        const looksLikeError = /error|denied|exceeded|invalid|rate limit|unauthor|forbidden/i.test(
          payload,
        );
        if (looksLikeError) {
          const compact = payload.replace(/\s+/g, ' ').slice(0, 300);
          throw new Error(
            `stream reported an error from ${params.endpoint.endpoint_id}: ${compact}`,
          );
        }
        continue;
      }

      const usage = readUsage(frame['usage']);
      if (usage) state.usage = usage;

      /*
       * Some relays deliver the failure as a well-formed JSON frame with an
       * `error` member and no choices. Surface it the same way rather than
       * treating it as an empty chunk.
       */
      const frameError = frame['error'];
      if (frameError !== undefined && frameError !== null) {
        const detail =
          typeof frameError === 'string' ? frameError : JSON.stringify(frameError).slice(0, 300);
        throw new Error(
          `stream reported an error from ${params.endpoint.endpoint_id}: ${detail}`,
        );
      }

      const delta = extractDelta(params.endpoint.protocol_type, frame);
      if (delta.text) state.text += delta.text;
      if (delta.reasoning) state.reasoning += delta.reasoning;
      if (delta.finishReason) state.finishReason = delta.finishReason;

      if (delta.text || delta.reasoning || delta.toolCalls.length > 0 || delta.finishReason) {
        await params.onDelta({
          text: delta.text,
          reasoning: delta.reasoning,
          toolCalls: delta.toolCalls,
          finishReason: delta.finishReason,
          ...(usage ? { usage } : {}),
        });
      }
    }

    const latencyMs = Math.max(1, Date.now() - startedAt);
    const tokensPerSec =
      state.usage.completionTokens > 0
        ? Number(((state.usage.completionTokens / latencyMs) * 1000).toFixed(2))
        : null;

    return {
      text: state.text,
      reasoning: state.reasoning,
      finishReason: state.finishReason,
      usage: state.usage,
      latencyMs,
      tokensPerSec,
      appliedThinkingGear: params.appliedThinkingGear,
    };
  } finally {
    release();
  }
}
