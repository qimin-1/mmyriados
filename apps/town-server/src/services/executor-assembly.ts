/**
 * Wires the executor's parts together.
 *
 * The lifecycle half needs a loop, and the loop needs context/settle/dispatch as
 * functions. This module is the single place those are connected, so neither half
 * depends on the other's internals.
 */
import type { Pool } from 'pg';

import type { AgentToolDispatcher } from './agent-tool-dispatcher.js';
import { buildStepContext } from './executor-context.js';
import { runToolLoop, type LoopDeps } from './executor-loop.js';
import { settleFromLoop } from './executor-settle-from-loop.js';
import { extractZoneTools } from './task-executor-support.js';
import { zoneUiSchema, type AgentIdentityRow, type TaskIdentityRow } from './task-executor-repo.js';

export interface AssemblyDeps {
  pool: Pool;
  dispatcher: AgentToolDispatcher;
  modelRouter: LoopDeps['modelRouter'];
  factExtractor: Parameters<typeof settleFromLoop>[0]['factExtractor'];
  eventQueue: Parameters<typeof settleFromLoop>[0]['eventQueue'];
  scrubber: { scrub(value: string): string };
  isEmergencyStopped: () => boolean;
  publishPulse: LoopDeps['publishPulse'];
  publishVisual: LoopDeps['publishVisual'];
  publishAlert: (kind: string, frame: Record<string, unknown>) => void;
  ownerTimezone?: string;
}

/** Builds the loop dependency object for one task/agent pair. */
export function assembleLoopDeps(
  deps: AssemblyDeps,
  task: TaskIdentityRow,
  agent: AgentIdentityRow,
): LoopDeps {
  const loopDeps: LoopDeps = {
    loadZoneTools: async (zoneId: string) => {
      const schema = await zoneUiSchema(deps.pool, zoneId).catch(() => null);
      return extractZoneTools(schema);
    },
    loadContext: async (input) =>
      buildStepContext({
        ...input,
        pool: deps.pool,
      }),
    modelRouter: deps.modelRouter,
    dispatcher: deps.dispatcher,
    scrubber: deps.scrubber,
    isEmergencyStopped: deps.isEmergencyStopped,
    publishPulse: deps.publishPulse,
    publishVisual: deps.publishVisual,
    settle: async ({ replyText, tokensUsed, agentRole }) => {
      await settleFromLoop({
        pool: deps.pool,
        task,
        agent,
        agentRole,
        replyText,
        tokensUsed,
        scrubber: deps.scrubber,
        factExtractor: deps.factExtractor,
        eventQueue: deps.eventQueue,
        alert: (reason: string) => {
          deps.publishAlert('TOAST_ERROR', { reason });
        },
      });
    },
    ...(deps.ownerTimezone ? { ownerTimezone: deps.ownerTimezone } : {}),
  };

  return loopDeps;
}

/** Runs the loop for one task/agent pair. */
export async function runAssembledLoop(
  deps: AssemblyDeps,
  task: TaskIdentityRow,
  agent: AgentIdentityRow,
): Promise<Awaited<ReturnType<typeof runToolLoop>>> {
  return runToolLoop(assembleLoopDeps(deps, task, agent), task, agent);
}
