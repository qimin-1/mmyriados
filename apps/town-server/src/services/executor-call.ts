/**
 * Runs one tool call for the loop, delegating to the dispatcher's JSON entry.
 *
 * The role gate is checked here so a worker can never reach a management tool,
 * and the dispatcher owns the payload shape so this module stays small.
 */
import type { AgentRole } from '@ai-town/shared-types';

import type { AgentToolDispatcher, ToolExecutionResult } from './agent-tool-dispatcher.js';
import type { ToolCallLike } from './executor-hop.js';
import { canCallTool } from './tool-rbac.js';
import { rbacRefusal } from './task-executor-support.js';

export interface CallContext {
  readonly zoneId: string;
  readonly agentId: string;
  readonly taskId: string;
  readonly role: AgentRole;
}

export interface CallDeps {
  dispatcher: AgentToolDispatcher;
  scrubber: { scrub(value: string): string };
}

/** Runs one tool call, refusing roles that may not use the tool. */
export async function executeToolCall(
  deps: CallDeps,
  call: ToolCallLike,
  where: CallContext,
): Promise<ToolExecutionResult> {
  if (!canCallTool(where.role, call.function.name)) {
    return { content: rbacRefusal(where.role, call.function.name), productive: false };
  }

  try {
    return await deps.dispatcher.executeFromJson(call.function.name, call.function.arguments, {
      agentId: where.agentId,
      role: where.role,
      zoneId: where.zoneId,
      taskId: where.taskId,
    });
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    const safe = deps.scrubber.scrub(reason);
    return {
      content: ['ERROR: ', call.function.name, ' failed: ', safe].join(''),
      productive: false,
    };
  }
}
