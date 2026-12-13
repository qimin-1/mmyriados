import { createHash, randomBytes } from 'node:crypto';
import http, { type IncomingMessage, type ServerResponse } from 'node:http';
import type { ThinkingGear } from '@ai-town/shared-types';
import { QuotaBlockedError } from './quota-ledger.js';
import { ModelRouter, NoHealthyModelError } from './router.js';
import type { ChatMessage, ToolChoice, ToolDefinition } from './types.js';

export interface ProxyTokenClaims {
  taskId: string;
  zoneId: string;
  agentId?: string;
  isSystemOverhead?: boolean;
  routingTag?: string;
  preferredModelId?: string;
  expiresAt: number;
}

export interface IssueProxyTokenInput {
  taskId: string;
  zoneId: string;
  agentId?: string;
  isSystemOverhead?: boolean;
  routingTag?: string;
  preferredModelId?: string;
  ttlMs?: number;
}

function hashToken(token: string): string {
  return createHash('sha256').update(token).digest('hex');
}

/**
 * Short-lived per-task bearer token registry for the blind local LLM + Embedding proxy.
 */
export class InternalProxyTokenRegistry {
  private readonly tokens = new Map<string, ProxyTokenClaims>();

  issueToken(input: IssueProxyTokenInput): string {
    const rawToken = `aitown_px_${randomBytes(24).toString('hex')}`;
    const ttlMs = Math.max(1000, input.ttlMs ?? 30 * 60 * 1000);
    this.tokens.set(hashToken(rawToken), {
      taskId: input.taskId,
      zoneId: input.zoneId,
      agentId: input.agentId,
      isSystemOverhead: input.isSystemOverhead,
      routingTag: input.routingTag,
      preferredModelId: input.preferredModelId,
      expiresAt: Date.now() + ttlMs,
    });
    return rawToken;
  }

  verifyToken(rawToken: string): ProxyTokenClaims | null {
    if (!rawToken) return null;
    const key = hashToken(rawToken);
    const claims = this.tokens.get(key);
    if (!claims) return null;
    if (claims.expiresAt <= Date.now()) {
      this.tokens.delete(key);
      return null;
    }
    return claims;
  }

  revokeToken(rawToken: string): boolean {
    return this.tokens.delete(hashToken(rawToken));
  }

  revokeByTask(taskId: string): number {
    let removed = 0;
    for (const [k, v] of this.tokens.entries()) {
      if (v.taskId === taskId) {
        this.tokens.delete(k);
        removed += 1;
      }
    }
    return removed;
  }

  pruneExpired(nowMs = Date.now()): number {
    let removed = 0;
    for (const [k, v] of this.tokens.entries()) {
      if (v.expiresAt <= nowMs) {
        this.tokens.delete(k);
        removed += 1;
      }
    }
    return removed;
  }
}

export type OutputScrubber = (text: string) => string;

const DEFAULT_SECRET_SCRUB_RE = /\b(sk-[A-Za-z0-9_-]{12,}|AIza[0-9A-Za-z_-]{20,})\b/g;

export const defaultOutputScrubber: OutputScrubber = (text) =>
  text.replace(DEFAULT_SECRET_SCRUB_RE, '[REDACTED_SECRET]');

function scrubMessage(msg: ChatMessage, scrub: OutputScrubber): ChatMessage {
  return {
    ...msg,
    content: msg.content != null ? scrub(msg.content) : null,
    ...(msg.reasoning_content !== undefined
      ? { reasoning_content: scrub(msg.reasoning_content) }
      : {}),
  };
}

function sendJson(res: ServerResponse, status: number, payload: unknown): void {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(body),
  });
  res.end(body);
}

async function readJsonBody(
  req: IncomingMessage,
  maxBytes: number,
): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buf.length;
    if (total > maxBytes) {
      throw new Error(`Request body exceeded ${maxBytes} bytes`);
    }
    chunks.push(buf);
  }
  const text = Buffer.concat(chunks).toString('utf8');
  return (text ? JSON.parse(text) : {}) as Record<string, unknown>;
}

function mapReasoningEffortToGear(val: unknown): ThinkingGear | undefined {
  if (val === 'off' || val === 'none') return 'off';
  if (val === 'low' || val === 'medium' || val === 'high' || val === 'max') return val;
  return undefined;
}

export interface InternalProxyHandlerOptions {
  router: ModelRouter;
  tokenRegistry: InternalProxyTokenRegistry;
  scrubOutput?: OutputScrubber;
  maxBodyBytes?: number;
}

/**
 * Node HTTP request handler for:
 * - POST /internal/llm-proxy/v1/chat/completions
 * - POST /internal/llm-proxy/v1/embeddings
 */
export function createInternalProxyHandler(options: InternalProxyHandlerOptions) {
  const scrub = options.scrubOutput ?? defaultOutputScrubber;
  const maxBodyBytes = options.maxBodyBytes ?? 2 * 1024 * 1024;

  return async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    const urlPath = (req.url ?? '').split('?')[0] ?? '';
    if (req.method !== 'POST') {
      sendJson(res, 405, { error: { message: 'Method not allowed' } });
      return;
    }

    const authHeader = req.headers.authorization ?? '';
    const token = authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : '';
    const claims = options.tokenRegistry.verifyToken(token);
    if (!claims) {
      sendJson(res, 401, { error: { code: 'UNAUTHORIZED', message: 'Invalid or expired proxy token' } });
      return;
    }

    let body: Record<string, unknown>;
    try {
      body = await readJsonBody(req, maxBodyBytes);
    } catch (err) {
      sendJson(res, 400, {
        error: { message: err instanceof Error ? err.message : 'Invalid JSON payload' },
      });
      return;
    }

    const quotaContext = {
      taskId: claims.taskId,
      zoneId: claims.zoneId,
      agentId: claims.agentId,
      isSystemOverhead: claims.isSystemOverhead,
    };

    try {
      if (urlPath === '/internal/llm-proxy/v1/chat/completions') {
        const wantsStream = body.stream === true;
        if (!wantsStream) {
          // Fall through to the existing blocking branch below.
        } else {
          const rawModel =
            typeof body.model === 'string' && body.model.length > 0 ? body.model : undefined;
          const explicitModel =
            rawModel && rawModel !== 'default' && rawModel !== 'auto'
              ? await options.router.getModel(rawModel)
              : null;

          // OpenAI-compatible SSE framing: one JSON object per `data:` line,
          // terminated by a finish_reason chunk and `[DONE]`.
          res.writeHead(200, {
            'Content-Type': 'text/event-stream; charset=utf-8',
            'Cache-Control': 'no-cache, no-transform',
            Connection: 'keep-alive',
            'X-Accel-Buffering': 'no',
          });

          /** True once a tool-call delta reached the client. */
          let emittedToolCall = false;
          /** Upstream's own finish reason, when it sent one. */
          let realFinish: string | null = null;
          /**
           * True once any delta reached the client. A failure after that cannot
           * be replayed as a whole turn without duplicating text.
           */
          let emitted = false;
          const writeChunk = (payload: Record<string, unknown>): void => {
            res.write(`data: ${JSON.stringify(payload)}\n\n`);
          };

          try {
            await options.router.chatCompletionStream({
              modelId: explicitModel?.model_id,
              routingTag: claims.routingTag,
              messages: Array.isArray(body.messages) ? (body.messages as ChatMessage[]) : [],
              tools: Array.isArray(body.tools) ? body.tools : undefined,
              toolChoice: body.tool_choice as ToolChoice | undefined,
              maxTokens: typeof body.max_tokens === 'number' ? body.max_tokens : undefined,
              temperature: typeof body.temperature === 'number' ? body.temperature : undefined,
              quotaContext,
              onDelta: (delta) => {
                const hasToolCalls = delta.toolCalls.length > 0;
                if (delta.text || delta.reasoning || hasToolCalls) {
                  emitted = true;
                  writeChunk({
                    id: 'chatcmpl-proxy',
                    object: 'chat.completion.chunk',
                    model: explicitModel?.model_id ?? 'auto',
                    choices: [
                      {
                        index: 0,
                        delta: {
                          ...(delta.text ? { content: scrub(delta.text) } : {}),
                          ...(delta.reasoning
                            ? { reasoning_content: scrub(delta.reasoning) }
                            : {}),
                          ...(hasToolCalls
                            ? {
                                tool_calls: delta.toolCalls.map((call) => ({
                                  index: call.index,
                                  ...(call.id ? { id: call.id } : {}),
                                  type: 'function',
                                  function: {
                                    ...(call.name ? { name: call.name } : {}),
                                    arguments: call.argumentsDelta,
                                  },
                                })),
                              }
                            : {}),
                        },
                        finish_reason: null,
                      },
                    ],
                  });
                }
                if (delta.toolCalls.length > 0) emittedToolCall = true;
                if (delta.finishReason) {
                  realFinish = delta.finishReason;
                }
              },
            });

            // Terminating chunk carries the finish_reason pi requires.
            writeChunk({
              id: 'chatcmpl-proxy',
              object: 'chat.completion.chunk',
              model: explicitModel?.model_id ?? 'auto',
              choices: [
                {
                  index: 0,
                  delta: {},
                  /*
                   * The real reason. It used to be `finished ? 'tool_calls' : 'stop'`,
                   * so an ordinary `stop` or a `length` cut-off was reported to the
                   * agent as a tool call — pi then waited for a tool result that never
                   * came.
                   */
                  finish_reason: emittedToolCall ? 'tool_calls' : (realFinish ?? 'stop'),
                },
              ],
            });
            res.write('data: [DONE]\n\n');
          } catch (err) {
            /*
             * Some providers serve blocking completions but reject streaming
             * for the same key: measured live, this endpoint answers
             * `4011 rate limit` on every stream while the blocking call
             * returns tool_calls normally. pi only speaks streaming, so
             * without this fallback the foundry agent settles with no tool
             * runs and every build fails with "no files written".
             *
             * The turn is replayed blocking only when nothing reached the
             * client yet — a partial stream cannot be completed without
             * duplicating the text the caller already saw.
             */
            if (!emitted) {
              try {
                const completion = await options.router.chatCompletion({
                  modelId: explicitModel?.model_id,
                  routingTag: claims.routingTag,
                  messages: Array.isArray(body.messages)
                    ? (body.messages as ChatMessage[])
                    : [],
                  tools: Array.isArray(body.tools)
                    ? (body.tools as ToolDefinition[])
                    : undefined,
                  toolChoice: body.tool_choice as ToolChoice | undefined,
                  maxTokens: typeof body.max_tokens === 'number' ? body.max_tokens : undefined,
                  temperature:
                    typeof body.temperature === 'number' ? body.temperature : undefined,
                  thinkingGear: mapReasoningEffortToGear(body.reasoning_effort),
                  quotaContext,
                });
                const reply = completion.message;
                const toolCalls = reply.tool_calls ?? [];
                writeChunk({
                  id: 'chatcmpl-proxy',
                  object: 'chat.completion.chunk',
                  model: completion.modelId,
                  choices: [
                    {
                      index: 0,
                      delta: {
                        ...(reply.content ? { content: scrub(reply.content) } : {}),
                        ...(reply.reasoning_content
                          ? { reasoning_content: scrub(reply.reasoning_content) }
                          : {}),
                        ...(toolCalls.length > 0
                          ? {
                              tool_calls: toolCalls.map((call, index) => ({
                                index,
                                id: call.id,
                                type: 'function',
                                function: {
                                  name: call.function.name,
                                  // Tool arguments are model output and can echo a
                                  // secret from context; the content field was
                                  // scrubbed but this one was not.
                                  arguments: scrub(call.function.arguments),
                                },
                              })),
                            }
                          : {}),
                      },
                      finish_reason: null,
                    },
                  ],
                });
                writeChunk({
                  id: 'chatcmpl-proxy',
                  object: 'chat.completion.chunk',
                  model: completion.modelId,
                  choices: [
                    {
                      index: 0,
                      delta: {},
                      finish_reason: toolCalls.length > 0 ? 'tool_calls' : 'stop',
                    },
                  ],
                });
              } catch (fallbackErr) {
                const message = scrub(
                  fallbackErr instanceof Error ? fallbackErr.message : 'stream failed',
                );
                writeChunk({ error: { code: 'UPSTREAM_PROXY_ERROR', message } });
              }
            } else {
              const message = scrub(err instanceof Error ? err.message : 'stream failed');
              writeChunk({ error: { code: 'UPSTREAM_PROXY_ERROR', message } });
            }
            res.write('data: [DONE]\n\n');
          } finally {
            // Always close: an unclosed stream is exactly what made pi retry.
            res.end();
          }
          return;
        }
      }

      if (urlPath === '/internal/llm-proxy/v1/chat/completions') {
        const rawModel = typeof body.model === 'string' && body.model.length > 0 ? body.model : undefined;
        const explicitModel =
          rawModel && rawModel !== 'default' && rawModel !== 'auto'
            ? await options.router.getModel(rawModel)
            : null;
        const modelId = explicitModel ? explicitModel.model_id : claims.preferredModelId;
        const messages = Array.isArray(body.messages) ? (body.messages as ChatMessage[]) : [];
        const tools = Array.isArray(body.tools) ? (body.tools as ToolDefinition[]) : undefined;

        const completion = await options.router.chatCompletion({
          modelId,
          routingTag: claims.routingTag,
          messages,
          tools,
          toolChoice: body.tool_choice as ToolChoice | undefined,
          temperature: typeof body.temperature === 'number' ? body.temperature : undefined,
          maxTokens: typeof body.max_tokens === 'number' ? body.max_tokens : undefined,
          thinkingGear: mapReasoningEffortToGear(body.reasoning_effort),
          quotaContext,
        });

        sendJson(res, 200, {
          id: completion.id,
          object: 'chat.completion',
          created: Math.floor(Date.now() / 1000),
          model: completion.modelId,
          choices: [
            {
              index: 0,
              message: scrubMessage(completion.message, scrub),
              finish_reason: completion.finishReason,
            },
          ],
          usage: {
            prompt_tokens: completion.usage.promptTokens,
            completion_tokens: completion.usage.completionTokens,
            total_tokens: completion.usage.totalTokens,
            completion_tokens_details: {
              reasoning_tokens: completion.usage.thinkingTokens,
            },
          },
        });
        return;
      }

      if (urlPath === '/internal/llm-proxy/v1/embeddings') {
        const rawModel = typeof body.model === 'string' && body.model.length > 0 ? body.model : undefined;
        const explicitModel =
          rawModel && rawModel !== 'default' && rawModel !== 'auto'
            ? await options.router.getModel(rawModel)
            : null;
        const input =
          typeof body.input === 'string' || Array.isArray(body.input)
            ? (body.input as string | string[])
            : '';

        const emb = await options.router.createEmbedding({
          modelId: explicitModel?.model_id,
          input,
          dimensions: typeof body.dimensions === 'number' ? body.dimensions : undefined,
          quotaContext,
        });

        if (!emb) {
          sendJson(res, 503, {
            error: {
              code: 'EMBEDDING_DISABLED_TRGM_FALLBACK',
              message: 'No enabled embedding model available',
            },
          });
          return;
        }

        sendJson(res, 200, {
          object: 'list',
          data: emb.embeddings.map((vec, index) => ({
            object: 'embedding',
            index,
            embedding: vec,
          })),
          model: emb.modelId,
          usage: {
            prompt_tokens: emb.usage.promptTokens,
            total_tokens: emb.usage.totalTokens,
          },
        });
        return;
      }

      sendJson(res, 404, { error: { message: `Unknown proxy route: ${urlPath}` } });
    } catch (err) {
      if (err instanceof QuotaBlockedError) {
        sendJson(res, 429, { error: { code: err.reason, message: err.message } });
        return;
      }
      if (err instanceof NoHealthyModelError) {
        sendJson(res, 503, { error: { code: 'NO_HEALTHY_MODEL', message: err.message } });
        return;
      }
      sendJson(res, 502, {
        error: {
          code: 'UPSTREAM_PROXY_ERROR',
          message: scrub(err instanceof Error ? err.message : 'Upstream proxy failure'),
        },
      });
    }
  };
}

export async function startInternalProxyServer(
  options: InternalProxyHandlerOptions & { host?: string; port?: number },
): Promise<{
  server: http.Server;
  host: string;
  port: number;
  baseUrl: string;
  close: () => Promise<void>;
}> {
  const host = options.host ?? '127.0.0.1';
  const port = options.port ?? 0;
  const handler = createInternalProxyHandler(options);
  const server = http.createServer((req, res) => {
    void handler(req, res);
  });

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, () => {
      server.removeListener('error', reject);
      resolve();
    });
  });

  const addr = server.address();
  const actualPort = typeof addr === 'object' && addr ? addr.port : port;
  return {
    server,
    host,
    port: actualPort,
    baseUrl: `http://${host}:${actualPort}/internal/llm-proxy`,
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()));
      }),
  };
}
