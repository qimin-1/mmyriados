import type { ProtocolType } from '@ai-town/shared-types';
import type {
  AnthropicThinkingBlock,
  ChatMessage,
  ToolCall,
  TokenUsage,
  UpstreamModelInfo,
} from './types.js';

export interface ParsedChatHttpResponse {
  id: string;
  message: ChatMessage;
  finishReason: string;
  usage: TokenUsage;
}

export function parseChatResponse(
  protocol: ProtocolType,
  raw: Record<string, unknown>,
): ParsedChatHttpResponse {
  if (protocol === 'OPENAI_COMPAT') {
    const choices = (raw.choices as Record<string, unknown>[] | undefined) ?? [];
    const first = choices[0] ?? {};
    const msg = (first.message as Record<string, unknown> | undefined) ?? {};
    const usageRaw = (raw.usage as Record<string, unknown> | undefined) ?? {};
    const completionDetails =
      (usageRaw.completion_tokens_details as Record<string, unknown> | undefined) ?? {};
    const promptTokens = Number(usageRaw.prompt_tokens ?? 0);
    const completionTokens = Number(usageRaw.completion_tokens ?? 0);
    const thinkingTokens = Number(completionDetails.reasoning_tokens ?? 0);
    const totalTokens = Number(usageRaw.total_tokens ?? promptTokens + completionTokens);
    const toolCalls = Array.isArray(msg.tool_calls) ? (msg.tool_calls as ToolCall[]) : undefined;
    return {
      id: String(raw.id ?? `chat_${Date.now()}`),
      finishReason: String(first.finish_reason ?? 'stop'),
      message: {
        role: 'assistant',
        content: msg.content === null || msg.content === undefined ? null : String(msg.content),
        ...(toolCalls && toolCalls.length > 0 ? { tool_calls: toolCalls } : {}),
        ...(typeof msg.reasoning_content === 'string'
          ? { reasoning_content: msg.reasoning_content }
          : {}),
      },
      usage: { promptTokens, completionTokens, thinkingTokens, totalTokens },
    };
  }

  if (protocol === 'OPENAI_RESPONSES') {
    const output = (raw.output as Record<string, unknown>[] | undefined) ?? [];
    const textParts: string[] = [];
    const reasoningParts: string[] = [];
    const toolCalls: ToolCall[] = [];
    for (const item of output) {
      if (item.type === 'message' && Array.isArray(item.content)) {
        for (const c of item.content as Record<string, unknown>[]) {
          if (typeof c.text === 'string') textParts.push(c.text);
        }
      } else if (item.type === 'reasoning' && Array.isArray(item.summary)) {
        for (const s of item.summary as Record<string, unknown>[]) {
          if (typeof s.text === 'string') reasoningParts.push(s.text);
        }
      } else if (item.type === 'function_call') {
        toolCalls.push({
          id: String(item.call_id ?? item.id ?? `call_${toolCalls.length}`),
          type: 'function',
          function: {
            name: String(item.name ?? ''),
            arguments: String(item.arguments ?? '{}'),
          },
        });
      }
    }
    const usageRaw = (raw.usage as Record<string, unknown> | undefined) ?? {};
    const outDetails =
      (usageRaw.output_tokens_details as Record<string, unknown> | undefined) ?? {};
    const promptTokens = Number(usageRaw.input_tokens ?? 0);
    const completionTokens = Number(usageRaw.output_tokens ?? 0);
    const thinkingTokens = Number(outDetails.reasoning_tokens ?? 0);
    return {
      id: String(raw.id ?? `resp_${Date.now()}`),
      finishReason: String(raw.status ?? 'completed'),
      message: {
        role: 'assistant',
        content: textParts.length > 0 ? textParts.join('') : null,
        ...(toolCalls.length > 0 ? { tool_calls: toolCalls } : {}),
        ...(reasoningParts.length > 0 ? { reasoning_content: reasoningParts.join('\n') } : {}),
      },
      usage: {
        promptTokens,
        completionTokens,
        thinkingTokens,
        totalTokens: Number(usageRaw.total_tokens ?? promptTokens + completionTokens),
      },
    };
  }

  if (protocol === 'ANTHROPIC') {
    const contentBlocks = (raw.content as Record<string, unknown>[] | undefined) ?? [];
    const textParts: string[] = [];
    const thinkingBlocks: AnthropicThinkingBlock[] = [];
    const thinkingTextParts: string[] = [];
    const toolCalls: ToolCall[] = [];
    for (const blk of contentBlocks) {
      if (blk.type === 'text' && typeof blk.text === 'string') {
        textParts.push(blk.text);
      } else if (blk.type === 'thinking' || blk.type === 'redacted_thinking') {
        thinkingBlocks.push({
          type: blk.type,
          ...(typeof blk.thinking === 'string' ? { thinking: blk.thinking } : {}),
          ...(typeof blk.signature === 'string' ? { signature: blk.signature } : {}),
          ...(typeof blk.data === 'string' ? { data: blk.data } : {}),
        });
        if (typeof blk.thinking === 'string') thinkingTextParts.push(blk.thinking);
      } else if (blk.type === 'tool_use') {
        toolCalls.push({
          id: String(blk.id ?? `toolu_${toolCalls.length}`),
          type: 'function',
          function: {
            name: String(blk.name ?? ''),
            arguments: JSON.stringify(blk.input ?? {}),
          },
        });
      }
    }
    const usageRaw = (raw.usage as Record<string, unknown> | undefined) ?? {};
    const promptTokens = Number(usageRaw.input_tokens ?? 0);
    const completionTokens = Number(usageRaw.output_tokens ?? 0);
    return {
      id: String(raw.id ?? `msg_${Date.now()}`),
      finishReason: String(raw.stop_reason ?? 'end_turn'),
      message: {
        role: 'assistant',
        content: textParts.length > 0 ? textParts.join('') : null,
        ...(toolCalls.length > 0 ? { tool_calls: toolCalls } : {}),
        ...(thinkingBlocks.length > 0 ? { thinking_blocks: thinkingBlocks } : {}),
        ...(thinkingTextParts.length > 0
          ? { reasoning_content: thinkingTextParts.join('\n') }
          : {}),
      },
      usage: {
        promptTokens,
        completionTokens,
        thinkingTokens: 0,
        totalTokens: promptTokens + completionTokens,
      },
    };
  }

  const candidates = (raw.candidates as Record<string, unknown>[] | undefined) ?? [];
  const first = candidates[0] ?? {};
  const content = (first.content as Record<string, unknown> | undefined) ?? {};
  const parts = (content.parts as Record<string, unknown>[] | undefined) ?? [];
  const textParts: string[] = [];
  const thoughtParts: string[] = [];
  const toolCalls: ToolCall[] = [];
  for (const p of parts) {
    if (p.thought === true && typeof p.text === 'string') {
      thoughtParts.push(p.text);
    } else if (typeof p.text === 'string') {
      textParts.push(p.text);
    } else if (p.functionCall && typeof p.functionCall === 'object') {
      const fc = p.functionCall as Record<string, unknown>;
      toolCalls.push({
        id: `gem_call_${toolCalls.length}`,
        type: 'function',
        function: {
          name: String(fc.name ?? ''),
          arguments: JSON.stringify(fc.args ?? {}),
        },
      });
    }
  }
  const usageMeta = (raw.usageMetadata as Record<string, unknown> | undefined) ?? {};
  const promptTokens = Number(usageMeta.promptTokenCount ?? 0);
  const completionTokens = Number(usageMeta.candidatesTokenCount ?? 0);
  const thinkingTokens = Number(usageMeta.thoughtsTokenCount ?? 0);
  return {
    id: `gem_${Date.now()}`,
    finishReason: String(first.finishReason ?? 'STOP'),
    message: {
      role: 'assistant',
      content: textParts.length > 0 ? textParts.join('') : null,
      ...(toolCalls.length > 0 ? { tool_calls: toolCalls } : {}),
      ...(thoughtParts.length > 0 ? { reasoning_content: thoughtParts.join('\n') } : {}),
    },
    usage: {
      promptTokens,
      completionTokens,
      thinkingTokens,
      totalTokens: Number(
        usageMeta.totalTokenCount ?? promptTokens + completionTokens + thinkingTokens,
      ),
    },
  };
}

export function parseModelsListResponse(
  protocol: ProtocolType,
  raw: Record<string, unknown>,
): UpstreamModelInfo[] {
  if (protocol === 'GEMINI') {
    const models = (raw.models as Record<string, unknown>[] | undefined) ?? [];
    return models.map((m) => {
      const fullName = String(m.name ?? '');
      return {
        id: fullName.replace(/^models\//, ''),
        displayName: typeof m.displayName === 'string' ? m.displayName : undefined,
        contextLimit: typeof m.inputTokenLimit === 'number' ? m.inputTokenLimit : undefined,
      };
    });
  }
  const data = (raw.data as Record<string, unknown>[] | undefined) ?? [];
  return data.map((m) => ({
    id: String(m.id ?? ''),
    displayName: typeof m.display_name === 'string' ? m.display_name : undefined,
    ownedBy: typeof m.owned_by === 'string' ? m.owned_by : undefined,
  }));
}
