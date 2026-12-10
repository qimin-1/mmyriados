/**
 * The "对话即设置" path (spec §1.2 iron law 7): an idle manager changes settings and
 * dispatches work from the chat window.
 *
 * Lives here rather than inline in the chat route for two reasons: that file is at
 * the 800-line rail, and the decision of *whether* to open the tool loop belongs
 * with the loop itself rather than in the middle of a streaming handler.
 *
 * The rule that makes this safe is the gate below: tools are offered only to an
 * **idle** agent with no task in flight. A side conversation must never touch a
 * running task's context, and a tool loop is exactly the thing that could.
 */
import type { ChatMessage } from '@ai-town/model-router';

import {
  runSidebandToolLoop,
  sidebandToolsForRole,
  type SidebandToolDefinition,
} from './sideband-tools.js';

export interface ChatToolContext {
  /** Role-filtered tool surface from the entrypoint; empty disables the loop. */
  readonly tools: readonly SidebandToolDefinition[];
  readonly runTool: (input: {
    agentId: string;
    toolName: string;
    args: Record<string, unknown>;
  }) => Promise<{ content: string }>;
  readonly callModel: (input: {
    messages: readonly ChatMessage[];
    tools: readonly SidebandToolDefinition[];
    maxTokens: number;
  }) => Promise<{
    content: string | null;
    toolCalls: readonly { id: string; name: string; args: Record<string, unknown> }[];
  }>;
  /** Announces each step, so the console shows what changed and when. */
  readonly stage?: (text: string) => void;
}

/**
 * Whether this turn may run tools at all.
 *
 * `activeTaskId` is the deciding fact: an agent with a task in flight answers
 * read-only, exactly as before, so this feature cannot disturb work in progress.
 */
export function canRunChatTools(input: {
  readonly hasSurface: boolean;
  readonly toolCount: number;
  readonly lifecycleState: string;
  readonly activeTaskId: string | null;
}): boolean {
  return (
    input.hasSurface &&
    input.toolCount > 0 &&
    input.lifecycleState === 'IDLE' &&
    !input.activeTaskId
  );
}

export interface ChatToolRun {
  /** Text to store as the agent's reply. */
  readonly reply: string;
  /** Tool names that ran, for the activity line and the log. */
  readonly toolsUsed: readonly string[];
  readonly capped: boolean;
}

/**
 * Parses a tool-call argument blob.
 *
 * A provider that returns malformed arguments must not throw the turn: an empty
 * object lets the tool report its own validation error, which the model can then
 * correct on the next round.
 */
export function parseToolArgs(raw: unknown): Record<string, unknown> {
  if (typeof raw !== 'string' || raw.trim().length === 0) return {};
  try {
    const parsed = JSON.parse(raw) as unknown;
    return parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : {};
  } catch {
    return {};
  }
}

/** Runs the loop and renders the reply the owner sees. */
export async function runChatTools(
  ctx: ChatToolContext,
  input: { agentId: string; messages: readonly ChatMessage[] },
): Promise<ChatToolRun> {
  const offered = sidebandToolsForRole(ctx.tools, () => true);
  ctx.stage?.('可执行对话');

  const loop = await runSidebandToolLoop(
    {
      callModel: ctx.callModel,
      runTool: async (call) => {
        ctx.stage?.('执行 ' + call.name);
        return ctx.runTool({
          agentId: input.agentId,
          toolName: call.name,
          args: call.args,
        });
      },
    },
    { messages: input.messages, tools: offered },
  );

  let reply = loop.text;
  if (reply.length === 0 && loop.toolsUsed.length > 0) {
    // The model acted but said nothing: report what it did, because an empty reply
    // reads as a broken chat rather than a completed action.
    reply = '已执行：' + loop.toolsUsed.join('、');
  }
  if (loop.capped) {
    reply += '\n（本轮已达到工具轮次上限，如未完成请再发一条）';
  }

  return { reply, toolsUsed: loop.toolsUsed, capped: loop.capped };
}
