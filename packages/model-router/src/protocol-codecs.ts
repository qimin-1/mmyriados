import type { ProtocolType } from '@ai-town/shared-types';
import type {
  ChatMessage,
  ToolChoice,
  ToolDefinition,
} from './types.js';
import { normalizeEndpointBaseUrl } from './normalize-base-url.js';

export interface BuiltChatHttpRequest {
  path: string;
  headers: Record<string, string>;
  body: Record<string, unknown>;
}

export function resolveProtocolUrl(
  baseUrl: string,
  protocol: ProtocolType,
  subPath: string,
): string {
  // A stored row may still carry `/chat/completions` from an older build, and
  // the owner may paste the full endpoint. Normalise here so every derived URL
  // is built from a base, never from an already-complete endpoint.
  const clean = normalizeEndpointBaseUrl(baseUrl);
  const normalizedSub = subPath.startsWith('/') ? subPath : `/${subPath}`;
  if (protocol === 'GEMINI') {
    if (/\/v1(beta)?$/i.test(clean)) {
      return `${clean}${normalizedSub}`;
    }
    return `${clean}/v1beta${normalizedSub}`;
  }
  if (/\/v[1-4](beta)?$/i.test(clean) || /\/compatible-mode\/v1$/i.test(clean)) {
    return `${clean}${normalizedSub}`;
  }
  return `${clean}/v1${normalizedSub}`;
}

export function buildAuthHeaders(
  protocol: ProtocolType,
  apiKey: string,
): Record<string, string> {
  const headers: Record<string, string> = {
    'content-type': 'application/json',
  };
  if (protocol === 'ANTHROPIC') {
    headers['x-api-key'] = apiKey;
    headers['anthropic-version'] = '2023-06-01';
  } else if (protocol === 'GEMINI') {
    headers['x-goog-api-key'] = apiKey;
  } else {
    headers['authorization'] = `Bearer ${apiKey}`;
  }
  return headers;
}

function serializeOpenAiMessages(
  messages: readonly ChatMessage[],
  preserveReasoningField: boolean,
): Record<string, unknown>[] {
  return messages.map((m) => {
    const out: Record<string, unknown> = {
      role: m.role,
      content: m.content,
    };
    if (m.name) out.name = m.name;
    if (m.tool_call_id) out.tool_call_id = m.tool_call_id;
    if (m.tool_calls && m.tool_calls.length > 0) out.tool_calls = m.tool_calls;
    if (preserveReasoningField && m.reasoning_content !== undefined) {
      out.reasoning_content = m.reasoning_content;
    }
    return out;
  });
}

function serializeResponsesInput(messages: readonly ChatMessage[]): {
  instructions?: string;
  input: Record<string, unknown>[];
} {
  const systemParts: string[] = [];
  const input: Record<string, unknown>[] = [];
  for (const m of messages) {
    if (m.role === 'system') {
      if (m.content) systemParts.push(m.content);
      continue;
    }
    if (m.role === 'tool') {
      input.push({
        type: 'function_call_output',
        call_id: m.tool_call_id ?? 'call_0',
        output: m.content ?? '',
      });
      continue;
    }
    if (m.role === 'assistant' && m.tool_calls && m.tool_calls.length > 0) {
      if (m.content) {
        input.push({ role: 'assistant', content: m.content });
      }
      for (const tc of m.tool_calls) {
        input.push({
          type: 'function_call',
          call_id: tc.id,
          name: tc.function.name,
          arguments: tc.function.arguments,
        });
      }
      continue;
    }
    input.push({ role: m.role, content: m.content ?? '' });
  }
  return {
    instructions: systemParts.length > 0 ? systemParts.join('\n\n') : undefined,
    input,
  };
}

function serializeAnthropicPayload(
  messages: readonly ChatMessage[],
  preserveReasoningField: boolean,
): { system?: string; messages: Record<string, unknown>[] } {
  const systemParts: string[] = [];
  const out: Record<string, unknown>[] = [];
  for (const m of messages) {
    if (m.role === 'system') {
      if (m.content) systemParts.push(m.content);
      continue;
    }
    if (m.role === 'tool') {
      out.push({
        role: 'user',
        content: [
          {
            type: 'tool_result',
            tool_use_id: m.tool_call_id ?? 'tool_0',
            content: m.content ?? '',
          },
        ],
      });
      continue;
    }
    if (m.role === 'assistant') {
      const blocks: Record<string, unknown>[] = [];
      if (preserveReasoningField && m.thinking_blocks) {
        for (const tb of m.thinking_blocks) {
          blocks.push({ ...tb });
        }
      }
      if (m.content) {
        blocks.push({ type: 'text', text: m.content });
      }
      if (m.tool_calls) {
        for (const tc of m.tool_calls) {
          let parsedInput: unknown = {};
          try {
            parsedInput = tc.function.arguments ? JSON.parse(tc.function.arguments) : {};
          } catch {
            parsedInput = { raw: tc.function.arguments };
          }
          blocks.push({
            type: 'tool_use',
            id: tc.id,
            name: tc.function.name,
            input: parsedInput,
          });
        }
      }
      out.push({ role: 'assistant', content: blocks.length > 0 ? blocks : '' });
      continue;
    }
    out.push({ role: 'user', content: m.content ?? '' });
  }
  return {
    system: systemParts.length > 0 ? systemParts.join('\n\n') : undefined,
    messages: out,
  };
}

function serializeGeminiPayload(
  messages: readonly ChatMessage[],
  preserveReasoningField: boolean,
): { systemInstruction?: Record<string, unknown>; contents: Record<string, unknown>[] } {
  const systemParts: string[] = [];
  const contents: Record<string, unknown>[] = [];
  for (const m of messages) {
    if (m.role === 'system') {
      if (m.content) systemParts.push(m.content);
      continue;
    }
    const parts: Record<string, unknown>[] = [];
    if (m.role === 'tool') {
      parts.push({
        functionResponse: {
          name: m.name ?? m.tool_call_id ?? 'tool',
          response: { content: m.content ?? '' },
        },
      });
      contents.push({ role: 'user', parts });
      continue;
    }
    if (m.role === 'assistant') {
      if (preserveReasoningField && m.reasoning_content) {
        parts.push({ thought: true, text: m.reasoning_content });
      }
      if (m.content) parts.push({ text: m.content });
      if (m.tool_calls) {
        for (const tc of m.tool_calls) {
          let args: unknown = {};
          try {
            args = tc.function.arguments ? JSON.parse(tc.function.arguments) : {};
          } catch {
            args = {};
          }
          parts.push({ functionCall: { name: tc.function.name, args } });
        }
      }
      contents.push({ role: 'model', parts });
      continue;
    }
    parts.push({ text: m.content ?? '' });
    contents.push({ role: 'user', parts });
  }
  return {
    systemInstruction:
      systemParts.length > 0 ? { parts: [{ text: systemParts.join('\n\n') }] } : undefined,
    contents,
  };
}

export function buildChatRequest(params: {
  protocol: ProtocolType;
  modelName: string;
  apiKey: string;
  messages: readonly ChatMessage[];
  preserveReasoningField: boolean;
  thinkingParams: Record<string, unknown>;
  stripTemperature: boolean;
  temperature?: number;
  maxTokens?: number;
  tools?: readonly ToolDefinition[];
  toolChoice?: ToolChoice;
}): BuiltChatHttpRequest {
  const headers = buildAuthHeaders(params.protocol, params.apiKey);

  if (params.protocol === 'OPENAI_COMPAT') {
    const body: Record<string, unknown> = {
      model: params.modelName,
      messages: serializeOpenAiMessages(params.messages, params.preserveReasoningField),
      ...params.thinkingParams,
    };
    if (!params.stripTemperature && params.temperature !== undefined) {
      body.temperature = params.temperature;
    }
    if (params.maxTokens !== undefined) body.max_tokens = params.maxTokens;
    if (params.tools && params.tools.length > 0) body.tools = params.tools;
    if (params.toolChoice !== undefined && params.tools && params.tools.length > 0) {
      body.tool_choice = params.toolChoice;
    }
    return { path: '/chat/completions', headers, body };
  }

  if (params.protocol === 'OPENAI_RESPONSES') {
    const { instructions, input } = serializeResponsesInput(params.messages);
    const body: Record<string, unknown> = {
      model: params.modelName,
      input,
      ...params.thinkingParams,
    };
    if (instructions) body.instructions = instructions;
    if (!params.stripTemperature && params.temperature !== undefined) {
      body.temperature = params.temperature;
    }
    if (params.maxTokens !== undefined) body.max_output_tokens = params.maxTokens;
    if (params.tools && params.tools.length > 0) {
      body.tools = params.tools.map((t) => ({
        type: 'function',
        name: t.function.name,
        description: t.function.description,
        parameters: t.function.parameters ?? { type: 'object', properties: {} },
      }));
    }
    return { path: '/responses', headers, body };
  }

  if (params.protocol === 'ANTHROPIC') {
    const { system, messages } = serializeAnthropicPayload(
      params.messages,
      params.preserveReasoningField,
    );
    const body: Record<string, unknown> = {
      model: params.modelName,
      max_tokens: params.maxTokens ?? 4096,
      messages,
      ...params.thinkingParams,
    };
    if (system) body.system = system;
    if (!params.stripTemperature && params.temperature !== undefined) {
      body.temperature = params.temperature;
    }
    if (params.tools && params.tools.length > 0) {
      body.tools = params.tools.map((t) => ({
        name: t.function.name,
        description: t.function.description ?? '',
        input_schema: t.function.parameters ?? { type: 'object', properties: {} },
      }));
    }
    return { path: '/messages', headers, body };
  }

  // GEMINI
  const { systemInstruction, contents } = serializeGeminiPayload(
    params.messages,
    params.preserveReasoningField,
  );
  const generationConfig: Record<string, unknown> = {
    ...params.thinkingParams,
  };
  if (!params.stripTemperature && params.temperature !== undefined) {
    generationConfig.temperature = params.temperature;
  }
  if (params.maxTokens !== undefined) {
    generationConfig.maxOutputTokens = params.maxTokens;
  }
  const body: Record<string, unknown> = {
    contents,
    generationConfig,
  };
  if (systemInstruction) body.systemInstruction = systemInstruction;
  if (params.tools && params.tools.length > 0) {
    body.tools = [
      {
        functionDeclarations: params.tools.map((t) => ({
          name: t.function.name,
          description: t.function.description ?? '',
          parameters: t.function.parameters ?? { type: 'object', properties: {} },
        })),
      },
    ];
  }
  const cleanModel = params.modelName.replace(/^models\//, '');
  return { path: `/models/${encodeURIComponent(cleanModel)}:generateContent`, headers, body };
}