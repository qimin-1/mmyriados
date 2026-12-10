/**
 * The bounded tool loop a side conversation may run.
 *
 * Spec §1.2 iron law 7 says the owner can change settings and dispatch work by
 * talking to an idle manager. SIDEBAND was a chat channel with no tools at all, so
 * "把预算调到 20 万" produced a polite acknowledgement and no change — the owner had
 * to file a DIRECTIVE, which creates a task, which is exactly what an idle
 * conversation is not.
 *
 * The loop is deliberately *not* the executor's: a side conversation must not own a
 * zone slot, write a checkpoint, or spend a task budget. It runs at most
 * `MAX_SIDEBAND_TURNS` turns with a small fixed tool surface, and every tool it can
 * reach is one the executor also exposes — nothing here widens a role's authority.
 *
 * The caller decides which tools to offer (`canCallTool` already filters by role);
 * this module only runs them.
 */
import type { ChatMessage, ToolDefinition } from '@ai-town/model-router';

/**
 * A tool as the model sees it.
 *
 * The router's own type, not a copy: a hand-written shape here had `description` as
 * required, which the real `ToolDefinition` (optional) cannot satisfy — the copy
 * would have rejected every genuine tool definition.
 */
export type SidebandToolDefinition = ToolDefinition;

/** One tool call the model asked for. */
export interface SidebandToolCall {
  readonly id: string;
  readonly name: string;
  readonly args: Record<string, unknown>;
}

/** What running a tool produced, in the shape the model reads back. */
export interface SidebandToolOutcome {
  readonly content: string;
}

export interface SidebandLoopDeps {
  /** One model turn. `tools` is empty on the last round so the model must answer. */
  callModel: (input: {
    messages: readonly ChatMessage[];
    tools: readonly SidebandToolDefinition[];
    maxTokens: number;
  }) => Promise<{
    content: string | null;
    toolCalls: readonly SidebandToolCall[];
  }>;
  /** Runs one tool. Rejections become a tool message, never a thrown loop. */
  runTool: (call: SidebandToolCall) => Promise<SidebandToolOutcome>;
}

export interface SidebandLoopResult {
  /** The final assistant text, which may be empty if the model only used tools. */
  readonly text: string;
  /** Names of the tools that ran, in order, for the activity line. */
  readonly toolsUsed: readonly string[];
  /**
   * True when the loop stopped because it hit the turn cap rather than the model
   * answering. The caller reports this honestly instead of pretending the reply is
   * complete.
   */
  readonly capped: boolean;
}

/** Turns a side conversation may take. Two is enough for "look then act". */
export const MAX_SIDEBAND_TURNS = 3;

/**
 * Runs the loop, returning whatever text the model ended with.
 *
 * Guarantees the loop terminates: each round either consumes a model turn or exits,
 * and the cap is on model turns. A tool that throws is reported to the model as
 * `ERROR: …`, which lets it choose another approach instead of the loop dying.
 */
export async function runSidebandToolLoop(
  deps: SidebandLoopDeps,
  input: {
    readonly messages: readonly ChatMessage[];
    readonly tools: readonly SidebandToolDefinition[];
  },
): Promise<SidebandLoopResult> {
  const messages: ChatMessage[] = [...input.messages];
  const toolsUsed: string[] = [];

  for (let turn = 0; turn < MAX_SIDEBAND_TURNS; turn += 1) {
    /*
     * The final turn is called without tools. A model that keeps asking for them
     * would otherwise never produce the sentence the owner is waiting for, and the
     * chat socket has no way to show "still thinking" indefinitely.
     */
    const isLast = turn === MAX_SIDEBAND_TURNS - 1;
    const offered = isLast ? [] : input.tools;

    const reply = await deps.callModel({ messages, tools: offered, maxTokens: 1024 });

    if (reply.toolCalls.length === 0 || isLast) {
      return {
        text: (reply.content ?? '').trim(),
        toolsUsed,
        capped: isLast && reply.toolCalls.length > 0,
      };
    }

    // The assistant turn carrying the calls has to be echoed before the results:
    // a provider rejects a tool message whose call id it never issued.
    messages.push({
      role: 'assistant',
      content: reply.content ?? '',
      tool_calls: reply.toolCalls.map((call) => ({
        id: call.id,
        type: 'function' as const,
        function: { name: call.name, arguments: JSON.stringify(call.args) },
      })),
    });

    for (const call of reply.toolCalls) {
      toolsUsed.push(call.name);
      let content: string;
      try {
        content = (await deps.runTool(call)).content;
      } catch (err) {
        content = `ERROR: ${err instanceof Error ? err.message : String(err)}`;
      }
      messages.push({ role: 'tool', tool_call_id: call.id, content });
    }
  }

  // Unreachable: the last iteration always returns. Kept so the signature is total.
  return { text: '', toolsUsed, capped: true };
}

/**
 * Which tools a side conversation may offer, given what the role can call and what
 * the town exposes.
 *
 * `dispatch_task` and the schedule tools are the point of the feature. The
 * destructive set is excluded even for the mayor: a delete or a zone teardown is an
 * operation that deserves a real approval row, not a chat turn the owner cannot see
 * the consequences of.
 */
const SIDEBAND_BLOCKED = new Set([
  'delete_zone',
  'teardown_zone',
  'revoke_approval',
  'cancel_task',
]);

export function sidebandToolsForRole(
  allTools: readonly SidebandToolDefinition[],
  canCall: (name: string) => boolean,
): SidebandToolDefinition[] {
  return allTools.filter((tool) => {
    const name = tool.function.name;
    if (SIDEBAND_BLOCKED.has(name)) return false;
    return canCall(name);
  });
}
