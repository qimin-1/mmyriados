/**
 * One model hop plus its tool calls.
 *
 * The loop lives in `executor-loop.ts`; this module owns a single turn: ask the
 * model, execute whatever tools it asks for, and report what happened. Splitting
 * here keeps each file small and makes one hop independently testable.
 */
import type { ChatMessage, ToolDefinition } from '@ai-town/model-router';
import { recoverToolCalls, stripMarkerToolCalls } from './marker-tool-calls.js';
import { dropTruncatedTail, looksTruncatedToolCall } from './marker-truncation.js';
import type { AgentIdentityRow, TaskIdentityRow } from './task-executor-repo.js';

/**
 * Longest tool result kept when replaying history to the model.
 *
 * Spec 10.4 puts the tool-output guard at 256KB uniformly; a 12000-character cap here
 * would silently discard everything a large-but-legal result carried before the model
 * ever saw it, which also made the depot overflow path pointless.
 */
export const MAX_TOOL_OUTPUT = 256 * 1024;

export interface ToolCallLike {
  readonly id: string;
  readonly type: 'function';
  readonly function: { readonly name: string; readonly arguments: string };
}

export interface HopRequest {
  readonly routingTag: string;
  readonly messages: readonly ChatMessage[];
  readonly tools: readonly ToolDefinition[];
  readonly maxTokens: number;
  readonly quota: {
    readonly zoneId: string;
    readonly agentId: string;
    readonly taskId: string;
  };
}

export type HopResponse = {
  readonly content: string;
  readonly toolCalls: readonly ToolCallLike[];
  readonly reasoning?: string;
  readonly tokens: number;
  /** True when the hop ran out of tokens inside a tool marker. */
  readonly truncated?: boolean;
};

/**
 * Normalises whatever the router returned into the shape the loop needs.
 *
 * Two providers behave differently here: a compliant one fills `tool_calls`, and
 * a DeepSeek-derived gateway writes the call into `content` as DSML markers. Both
 * are recovered into real calls; the marker text is stripped so the visible reply
 * never shows markup.
 */
export function readHopResponse(
  raw: {
    message: { content: string | null; tool_calls?: ToolCallLike[]; reasoning_content?: string };
    usage: { totalTokens: number };
  },
  idSeed = 'call',
): HopResponse {
  const reasoning = raw.message.reasoning_content;
  const declared = raw.message.tool_calls ?? [];
  const text = raw.message.content ?? '';

  // Compliant path: nothing to recover.
  if (declared.length > 0) {
    const base: HopResponse = { content: text, toolCalls: declared, tokens: raw.usage.totalTokens };
    return reasoning && reasoning.length > 0 ? { ...base, reasoning } : base;
  }

  const recovered = recoverToolCalls(text, idSeed);
  if (recovered.length === 0) {
    // A half-written call must not be shown to the owner as prose, and the loop
    // needs to know it was a truncation rather than a decision.
    const truncated = looksTruncatedToolCall(text);
    const visible = truncated ? dropTruncatedTail(text) : text;
    const base: HopResponse = {
      content: visible,
      toolCalls: [],
      tokens: raw.usage.totalTokens,
      ...(truncated ? { truncated: true } : {}),
    };
    return reasoning && reasoning.length > 0 ? { ...base, reasoning } : base;
  }

  // A call whose arguments came back empty is the one failure mode that cannot be
  // diagnosed from the result alone, so the raw marker text is logged once. The
  // excerpt is bounded and is meant for the operator log, not for the model.
  const emptyArgs = recovered.some((call) => {
    const args = call.function.arguments;
    return args === '{}' || args.length <= 2;
  });
  if (emptyArgs) {
    console.log(
      '[executor] empty-args marker excerpt: ' + JSON.stringify(text.slice(0, 600)),
    );
  }

  const base: HopResponse = {
    content: stripMarkerToolCalls(text),
    toolCalls: recovered,
    tokens: raw.usage.totalTokens,
  };
  return reasoning && reasoning.length > 0 ? { ...base, reasoning } : base;
}

/** Identity triple used by tool execution and quota accounting. */
export function taskAgentRef(
  task: TaskIdentityRow,
  agent: AgentIdentityRow,
): { zoneId: string; agentId: string; taskId: string } {
  return {
    zoneId: task.target_zone_id,
    agentId: agent.agent_id,
    taskId: task.task_id,
  };
}
