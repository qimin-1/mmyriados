/**
 * Message construction for the tool loop.
 *
 * Building chat messages is fiddly (field presence changes per provider), so the
 * shapes live here: assistant turns must be replayed verbatim, tool results must
 * carry `tool_call_id`, and reasoning must survive between hops.
 */
import type { ChatMessage } from '@ai-town/model-router';

export interface ToolCallLike {
  readonly id: string;
  readonly type: 'function';
  readonly function: { readonly name: string; readonly arguments: string };
}

/**
 * Assistant turn replayed on the next hop.
 *
 * `reasoning_content` is included only when the provider sent one: sending an
 * empty string makes some providers reject the turn, and dropping a real
 * reasoning trace makes others lose the chain of thought.
 */
export function assistantTurn(
  content: string,
  toolCalls: readonly ToolCallLike[],
  reasoning?: string,
): ChatMessage {
  const base: ChatMessage = {
    role: 'assistant',
    content: content.length > 0 ? content : null,
    tool_calls: [...toolCalls],
  };
  if (reasoning && reasoning.length > 0) {
    return { ...base, reasoning_content: reasoning };
  }
  return base;
}

/** Tool result turn, addressed to the call that produced it. */
export function toolResultTurn(
  callId: string,
  toolName: string,
  content: string,
): ChatMessage {
  return {
    role: 'tool',
    tool_call_id: callId,
    name: toolName,
    content,
  };
}

/** System turn for a pre-assembled context slot. */
export function systemTurn(content: string): ChatMessage {
  return { role: 'system', content };
}

/** User turn carrying the task objective. */
export function userTurn(content: string): ChatMessage {
  return { role: 'user', content };
}
