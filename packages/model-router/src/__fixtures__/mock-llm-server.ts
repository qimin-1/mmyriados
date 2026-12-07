import http, { type IncomingMessage, type ServerResponse } from 'node:http';

export interface RecordedUpstreamRequest {
  method: string;
  url: string;
  headers: Record<string, string | string[] | undefined>;
  body: Record<string, unknown> | null;
  receivedAtMs: number;
}

export interface MockModelBehavior {
  rejectReasoningEffort?: boolean;
  rejectReasoningContent?: boolean;
  always429?: boolean;
  retryAfterSec?: number;
  forceToolCallName?: string;
  responseText?: string;
  reasoningContent?: string;
  promptTokens?: number;
  completionTokens?: number;
  thinkingTokens?: number;
  embeddingDim?: number;
}

export class MockUpstreamLLMServer {
  private server: http.Server | null = null;
  private port = 0;
  private readonly requests: RecordedUpstreamRequest[] = [];
  private readonly modelBehaviors = new Map<string, MockModelBehavior>();
  private availableModels: Array<{ id: string; owned_by?: string }> = [
    { id: 'mock-chat-primary', owned_by: 'mock-org' },
    { id: 'mock-chat-no-thinking', owned_by: 'mock-org' },
    { id: 'mock-chat-backup', owned_by: 'mock-org' },
    { id: 'mock-embed-1024', owned_by: 'mock-org' },
  ];

  setModelBehavior(modelName: string, behavior: MockModelBehavior): void {
    this.modelBehaviors.set(modelName, behavior);
  }

  setAvailableModels(models: Array<{ id: string; owned_by?: string }>): void {
    this.availableModels = models;
  }

  getRequests(): RecordedUpstreamRequest[] {
    return [...this.requests];
  }

  reset(): void {
    this.requests.length = 0;
    this.modelBehaviors.clear();
  }

  get baseUrl(): string {
    return `http://127.0.0.1:${this.port}/v1`;
  }

  get rootUrl(): string {
    return `http://127.0.0.1:${this.port}`;
  }

  async start(): Promise<string> {
    if (this.server) return this.baseUrl;
    this.server = http.createServer((req, res) => {
      void this.handleRequest(req, res);
    });
    await new Promise<void>((resolve, reject) => {
      this.server!.once('error', reject);
      this.server!.listen(0, '127.0.0.1', () => {
        this.server!.removeListener('error', reject);
        resolve();
      });
    });
    const addr = this.server.address();
    this.port = typeof addr === 'object' && addr ? addr.port : 0;
    return this.baseUrl;
  }

  async stop(): Promise<void> {
    if (!this.server) return;
    const srv = this.server;
    this.server = null;
    await new Promise<void>((resolve, reject) => {
      srv.close((err) => (err ? reject(err) : resolve()));
    });
  }

  private async readBody(req: IncomingMessage): Promise<Record<string, unknown> | null> {
    const chunks: Buffer[] = [];
    for await (const c of req) {
      chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c));
    }
    const txt = Buffer.concat(chunks).toString('utf8');
    if (!txt) return null;
    return JSON.parse(txt) as Record<string, unknown>;
  }

  private sendJson(
    res: ServerResponse,
    status: number,
    payload: unknown,
    extraHeaders?: Record<string, string>,
  ): void {
    const text = JSON.stringify(payload);
    res.writeHead(status, {
      'content-type': 'application/json',
      'content-length': Buffer.byteLength(text),
      ...extraHeaders,
    });
    res.end(text);
  }

  private async handleRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const urlPath = (req.url ?? '').split('?')[0] ?? '';
    const body = req.method === 'POST' ? await this.readBody(req) : null;
    this.requests.push({
      method: req.method ?? 'GET',
      url: urlPath,
      headers: { ...req.headers },
      body,
      receivedAtMs: Date.now(),
    });

    if (req.method === 'GET' && urlPath === '/v1/models') {
      this.sendJson(res, 200, {
        object: 'list',
        data: this.availableModels,
      });
      return;
    }

    if (req.method === 'GET' && urlPath === '/v1beta/models') {
      this.sendJson(res, 200, {
        models: this.availableModels.map((m) => ({
          name: `models/${m.id}`,
          displayName: m.id,
          inputTokenLimit: 128000,
        })),
      });
      return;
    }

    if (req.method === 'POST' && urlPath === '/v1/embeddings') {
      const modelName = String(body?.model ?? 'mock-embed-1024');
      const behavior = this.modelBehaviors.get(modelName) ?? {};
      if (behavior.always429) {
        this.sendJson(
          res,
          429,
          { error: { message: 'Rate limit exceeded for embeddings', type: 'rate_limit' } },
          { 'retry-after': String(behavior.retryAfterSec ?? 5) },
        );
        return;
      }
      const dim = Number(body?.dimensions ?? behavior.embeddingDim ?? 1024);
      const inputs = Array.isArray(body?.input)
        ? (body.input as string[])
        : [String(body?.input ?? '')];
      const data = inputs.map((text, idx) => {
        const vec = new Array<number>(dim).fill(0);
        for (let i = 0; i < dim; i++) {
          vec[i] = Number((((text.charCodeAt(i % Math.max(1, text.length)) + i) % 97) / 100).toFixed(4));
        }
        return { object: 'embedding', index: idx, embedding: vec };
      });
      this.sendJson(res, 200, {
        object: 'list',
        model: modelName,
        data,
        usage: { prompt_tokens: behavior.promptTokens ?? 12, total_tokens: behavior.promptTokens ?? 12 },
      });
      return;
    }

    if (req.method === 'POST' && urlPath === '/v1/chat/completions') {
      const modelName = String(body?.model ?? 'mock-chat-primary');
      const behavior = this.modelBehaviors.get(modelName) ?? {};

      if (behavior.always429) {
        this.sendJson(
          res,
          429,
          { error: { message: 'Too many requests', type: 'rate_limit_exceeded' } },
          { 'retry-after': String(behavior.retryAfterSec ?? 10) },
        );
        return;
      }

      if (behavior.rejectReasoningEffort && body && 'reasoning_effort' in body) {
        this.sendJson(res, 400, {
          error: {
            message: "Unknown parameter: 'reasoning_effort' is not supported by this model",
            type: 'invalid_request_error',
          },
        });
        return;
      }

      const msgs = (body?.messages as Array<Record<string, unknown>> | undefined) ?? [];
      if (
        behavior.rejectReasoningContent &&
        msgs.some((m) => 'reasoning_content' in m && m.reasoning_content !== undefined)
      ) {
        this.sendJson(res, 400, {
          error: {
            message: "Invalid message field: 'reasoning_content' is not allowed",
            type: 'invalid_request_error',
          },
        });
        return;
      }

      const tools = (body?.tools as Array<Record<string, unknown>> | undefined) ?? [];
      const hasToolResult = msgs.some((m) => m.role === 'tool');
      const promptTokens = behavior.promptTokens ?? 40;
      const completionTokens = behavior.completionTokens ?? 20;
      const thinkingTokens = behavior.thinkingTokens ?? ('reasoning_effort' in (body ?? {}) ? 15 : 0);

      // If tools are passed and no tool result yet, emit tool_call when ping_probe or forceToolCallName or user asks for tool
      const lastUserText = String(msgs[msgs.length - 1]?.content ?? '');
      const shouldCallTool =
        !hasToolResult &&
        tools.length > 0 &&
        (behavior.forceToolCallName !== undefined ||
          lastUserText.includes('ping_probe') ||
          lastUserText.includes('USE_TOOL'));

      if (shouldCallTool) {
        const firstTool = (tools[0]?.function as Record<string, unknown> | undefined) ?? {};
        const toolName = behavior.forceToolCallName ?? String(firstTool.name ?? 'ping_probe');
        this.sendJson(res, 200, {
          id: `chatcmpl_mock_${Date.now()}`,
          object: 'chat.completion',
          model: modelName,
          choices: [
            {
              index: 0,
              finish_reason: 'tool_calls',
              message: {
                role: 'assistant',
                content: null,
                reasoning_content:
                  behavior.reasoningContent ?? 'Step-by-step reasoning before invoking tool.',
                tool_calls: [
                  {
                    id: 'call_mock_1',
                    type: 'function',
                    function: {
                      name: toolName,
                      arguments: JSON.stringify({ nonce: 'ok' }),
                    },
                  },
                ],
              },
            },
          ],
          usage: {
            prompt_tokens: promptTokens,
            completion_tokens: completionTokens,
            total_tokens: promptTokens + completionTokens,
            completion_tokens_details: { reasoning_tokens: thinkingTokens },
          },
        });
        return;
      }

      this.sendJson(res, 200, {
        id: `chatcmpl_mock_${Date.now()}`,
        object: 'chat.completion',
        model: modelName,
        choices: [
          {
            index: 0,
            finish_reason: 'stop',
            message: {
              role: 'assistant',
              content: behavior.responseText ?? `mock-ok:${modelName}`,
              ...(behavior.reasoningContent ? { reasoning_content: behavior.reasoningContent } : {}),
            },
          },
        ],
        usage: {
          prompt_tokens: promptTokens,
          completion_tokens: completionTokens,
          total_tokens: promptTokens + completionTokens,
          completion_tokens_details: { reasoning_tokens: thinkingTokens },
        },
      });
      return;
    }

    if (req.method === 'POST' && urlPath === '/v1/messages') {
      const modelName = String(body?.model ?? 'mock-claude');
      const behavior = this.modelBehaviors.get(modelName) ?? {};
      this.sendJson(res, 200, {
        id: `msg_mock_${Date.now()}`,
        type: 'message',
        role: 'assistant',
        model: modelName,
        stop_reason: 'end_turn',
        content: [
          { type: 'thinking', thinking: 'Anthropic reasoning trace', signature: 'sig_abc' },
          { type: 'text', text: behavior.responseText ?? `anthropic-ok:${modelName}` },
        ],
        usage: {
          input_tokens: behavior.promptTokens ?? 30,
          output_tokens: behavior.completionTokens ?? 15,
        },
      });
      return;
    }

    this.sendJson(res, 404, { error: { message: `Mock route not found: ${req.method} ${urlPath}` } });
  }
}
