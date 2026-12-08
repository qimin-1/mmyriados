/**
 * Wires the executor's parts together.
 *
 * The lifecycle half needs a loop, and the loop needs context/settle/dispatch as
 * functions. This module is the single place those are connected, so neither half
 * depends on the other's internals.
 */
import type { Pool } from 'pg';

import { getMunicipalZone } from '@ai-town/municipal-zones';

import type { AgentToolDispatcher } from './agent-tool-dispatcher.js';
import { buildStepContext, type ContextInput } from './executor-context.js';
import { runToolLoop, type LoopDeps } from './executor-loop.js';
import { settleFromLoop } from './executor-settle-from-loop.js';
import { appendRawTurns, compactCheckpointTurns } from './task-checkpoint-turns.js';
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
  /** Long-term recall: memories written by settle are read back before a step. */
  memorySearch?: ContextInput['memorySearch'];
  embedQuery?: ContextInput['embedQuery'];
  activeEmbeddingDim?: number | null;
  /** Real model window for this agent, resolved per step. */
  contextLimitFor?: (agentId: string) => Promise<number>;
}

/** Builds the loop dependency object for one task/agent pair. */
export function assembleLoopDeps(
  deps: AssemblyDeps,
  task: TaskIdentityRow,
  agent: AgentIdentityRow,
  signal?: AbortSignal,
): LoopDeps {
  const loopDeps: LoopDeps = {
    ...(signal ? { signal } : {}),
    loadZoneTools: async (zoneId: string) => {
      const schema = await zoneUiSchema(deps.pool, zoneId).catch(() => null);
      const declared = extractZoneTools(schema);
      if (declared.length > 0) return declared;
      // Rows seeded before the tools were carried in the UI schema have none.
      // The plugin declaration is the authority for a municipal zone, so fall
      // back to it rather than handing the model an empty tool list.
      const plugin = getMunicipalZone(zoneId);
      return plugin ? extractZoneTools({ tools: plugin.tools }) : declared;
    },
    loadContext: async (input) => {
      const physical = await deps.contextLimitFor?.(input.agentId).catch(() => null);
      return buildStepContext({
        ...input,
        pool: deps.pool,
        ...(deps.memorySearch ? { memorySearch: deps.memorySearch } : {}),
        ...(deps.embedQuery ? { embedQuery: deps.embedQuery } : {}),
        ...(deps.activeEmbeddingDim !== undefined
          ? { activeEmbeddingDim: deps.activeEmbeddingDim }
          : {}),
        ...(physical ? { physicalContextLimit: physical } : {}),
      });
    },
    modelRouter: deps.modelRouter,
    dispatcher: deps.dispatcher,
    scrubber: deps.scrubber,
    isEmergencyStopped: deps.isEmergencyStopped,
    publishPulse: deps.publishPulse,
    publishVisual: deps.publishVisual,
    persistTurns: async (turns) => {
      await appendRawTurns(deps.pool, task.task_id, turns);
    },
    compactTurns: async () => {
      await compactCheckpointTurns(deps.pool, task.task_id);
    },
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
  signal?: AbortSignal,
): Promise<Awaited<ReturnType<typeof runToolLoop>>> {
  return runToolLoop(assembleLoopDeps(deps, task, agent, signal), task, agent);
}
