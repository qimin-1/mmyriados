/**
 * The side-conversation tool surface (spec §1.2 iron law 7).
 *
 * A chat turn has no zone lease and no task, so it runs on a synthetic task id: the
 * dispatcher needs one for the audit trail, and `chat:<agent>` says plainly where the
 * call came from. Lives outside `index.ts` because that file sits on the 800-line rail
 * and this is a self-contained pair of closures.
 *
 * The role check is the load-bearing line. The offered tool list is already filtered by
 * role when it is built, but a model can name a tool it was not offered, so the call is
 * re-checked here against the *speaking* agent's real role before anything executes.
 */
import type { AgentRole } from '@ai-town/shared-types';
import type { Pool } from 'pg';

import type { ToolExecutionResult } from './agent-tool-dispatcher.js';
import type { KERNEL_TOOL_DEFINITIONS } from './kernel-tools.js';
import { canCallTool } from './tool-rbac.js';

export interface ChatToolWiring {
  readonly pool: Pool;
  readonly execute: (input: {
    toolName: string;
    args: Record<string, unknown>;
    agent: { agentId: string; role: AgentRole; zoneId: string; taskId?: string };
  }) => Promise<ToolExecutionResult>;
}

export interface ChatToolEntryPoints {
  readonly definitions: () => typeof KERNEL_TOOL_DEFINITIONS;
  readonly run: (input: {
    agentId: string;
    toolName: string;
    args: Record<string, unknown>;
  }) => Promise<{ content: string; productive: boolean }>;
}

/** Builds the two entry points the chat route uses, sharing one role lookup. */
export function createChatToolEntryPoints(
  wiring: ChatToolWiring,
  definitions: typeof KERNEL_TOOL_DEFINITIONS,
): ChatToolEntryPoints {
  return {
    definitions: () => definitions,
    run: async ({ agentId, toolName, args }) => {
      const row = await wiring.pool.query<{ role: AgentRole; current_zone_id: string }>(
        'SELECT role, current_zone_id FROM agents WHERE agent_id = $1',
        [agentId],
      );
      const agentRow = row.rows[0];
      if (!agentRow) return { content: 'ERROR: agent not found', productive: false };
      if (!canCallTool(agentRow.role, toolName)) {
        return { content: `ERROR: ${agentRow.role} may not call ${toolName}`, productive: false };
      }
      const result = await wiring.execute({
        toolName,
        args,
        agent: {
          agentId,
          role: agentRow.role,
          zoneId: agentRow.current_zone_id,
          /*
           * No task id. `chat:<agentId>` is not a UUID, and it reached
           * `task_checkpoints.task_id` / `tasks.parent_task_id` casts as
           * `invalid input syntax for type uuid`, so every task-bound tool failed in
           * chat. The dispatcher refuses those tools when the id is absent.
           */
          taskId: undefined,
        },
      });
      return { content: result.content, productive: result.productive };
    },
  };
}
