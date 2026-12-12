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
import { readZoneToolsMap, type ZoneToolsFromDiskResult } from './zone-tools-map.js';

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
  /** Zone packages live here; a dynamic zone declares its tools on disk. */
  dataDir: string;
  /** Long-term recall: memories written by settle are read back before a step. */
  memorySearch?: ContextInput['memorySearch'];
  embedQuery?: ContextInput['embedQuery'];
  activeEmbeddingDim?: number | null;
  /** Real model window for this agent, resolved per step. */
  contextLimitFor?: (agentId: string) => Promise<number>;
  /** Town-wide environment digest injected into slot 6 (spec §3.3/§3.4). */
  worldDigest?: ContextInput['worldDigest'];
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
      // Municipal plugin first: it is the in-code authority and needs no query.
      const plugin = getMunicipalZone(zoneId);
      if (plugin) {
        const declared = extractZoneTools({ tools: plugin.tools });
        if (declared.length > 0) return declared;
      }

      // Seeded and foundry-built zones carry their declaration in one of two
      // places; both are consulted because a zone may legitimately have either.
      const schema = await zoneUiSchema(deps.pool, zoneId).catch(() => null);
      const fromSchema = extractZoneTools(schema);
      if (fromSchema.length > 0) return fromSchema;

      /*
       * A foundry-built zone declares tools only on disk: `tools.map.json` is
       * what the validator checked and what `runZoneTool` resolves names
       * against, and its UI schema holds widgets only. Without this read the
       * model got an empty list for every zone the foundry ever built — the
       * tools existed and were callable by name, but nothing ever told the
       * model their names.
       */
      const onDisk = await readZoneToolsMap(deps.dataDir, zoneId).catch(
        (): ZoneToolsFromDiskResult => ({ tools: [] }),
      );
      if (onDisk.error) {
        deps.publishAlert('TOAST_WARNING', {
          reason: `zone ${zoneId} tools.map.json unusable: ${onDisk.error}`,
        });
      }
      return onDisk.tools;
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
        ...(deps.worldDigest ? { worldDigest: deps.worldDigest } : {}),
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
    settle: async ({ replyText, tokensUsed, agentRole, durationMs, tokenSplit }) => {
      await settleFromLoop({
        pool: deps.pool,
        task,
        agent,
        agentRole,
        replyText,
        tokensUsed,
        // Wall-clock time the loop held the agent, so the activation row is not `0ms`.
        ...(typeof durationMs === 'number' ? { durationMs } : {}),
        ...(tokenSplit ? { tokenSplit } : {}),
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
  onSpend?: (tokensSoFar: number) => void,
): Promise<Awaited<ReturnType<typeof runToolLoop>>> {
  const loopDeps = assembleLoopDeps(deps, task, agent, signal);
  if (onSpend) loopDeps.onSpend = onSpend;
  return runToolLoop(loopDeps, task, agent);
}
