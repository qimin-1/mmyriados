/**
 * Context assembly for one task step.
 *
 * Six slots, in a fixed order, built entirely from data the town already has:
 * core memory, borrowed skills, pre-task playbooks, the objective, and the
 * dynamic tail. Slot 1 is byte-stable across turns, which is what lets the
 * upstream prefix cache hit.
 */
import { assembleAgentContext, type CoreMemoryBlock, type PendingCoreMemOp, type PlaybookCardInput } from '@ai-town/memory-engine';
import type { ToolDefinition } from '@ai-town/model-router';
import { modelToolsToZoneTools } from './executor-tool-shapes.js';
import type { AgentRole } from '@ai-town/shared-types';
import type { Pool } from 'pg';

import { toBorrowedSkill, toCoreMemoryBlock, toPlaybookCard } from './executor-mappers.js';
import type { PersistedTurn } from './task-checkpoint-turns.js';
import { ensureReasoningField, legalizeTurns } from './turn-legalizer.js';
import { recordInjectedPlaybooks } from './tool-repo-memory.js';
import {
  archiveSummariesForZone,
  borrowedSkillsForTask,
  coreMemoryBlocksFor,
  latestCheckpoint,
  pendingCoreMemOpsFor,
  playbooksForZone,
  rolePrompt,
  wakeupEventsForTask,
} from './task-executor-repo.js';
import {
  defaultRolePrompt,
  memoryNamespaceFor,
  normalizeDirectives,
  rolePromptKey,
  stepIdempotencyKey,
} from './task-executor-support.js';

export interface StepContext {
  /** Six assembled prompt slots. */
  readonly systemPromptMessages: readonly string[];
  /** Playbook ids that made it into slot 3, so settlement can score them. */
  readonly injectedPlaybookIds: readonly string[];
  /**
   * The checkpoint's persisted turns, so a resumed task continues with its own
   * history instead of starting from the system prompt alone.
   */
  readonly recentTurns: readonly PersistedTurn[];
  /** True when the prompt reached the compaction threshold (default 85%). */
  readonly compactionDue: boolean;
}

/** Physical context window assumed when the endpoint does not declare one. */
const DEFAULT_PHYSICAL_CONTEXT_LIMIT = 128_000;

/** Long-term memories pulled into slot 6 per step. */
const MEMORY_RECALL_LIMIT = 5;

export interface MemoryRecallPort {
  searchMemories(input: {
    namespace: string;
    queryText: string;
    activeEmbeddingDim: number | null;
    queryEmbedding?: readonly number[] | null;
    limit?: number;
  }): Promise<{
    mode: string;
    results: ReadonlyArray<{ category: string; content: string; score: number }>;
  }>;
}

export interface ContextInput {
  readonly pool: Pool;
  readonly agentId: string;
  readonly role: string;
  readonly zoneId: string;
  readonly taskId: string;
  readonly objective: string;
  /** Tools already in model shape (kernel + zone, already converted). */
  readonly tools: readonly ToolDefinition[];
  readonly ownerTimezone?: string;
  /** Long-term memory retrieval; absent means "no recall this step". */
  readonly memorySearch?: MemoryRecallPort;
  /** Vectorises the query with the model that vectorised the facts. */
  readonly embedQuery?: (text: string) => Promise<number[] | null>;
  readonly activeEmbeddingDim?: number | null;
  /** Real model window; the assembler clamps this against the role ceiling. */
  readonly physicalContextLimit?: number;
  /**
   * Town-wide ambient digest for slot 6 (spec §3.3/§3.4, ~800 tokens).
   *
   * Supplied as a builder rather than text so it is generated per step: a busy
   * town at 09:00 and a calm one at 21:00 should not look identical, and a
   * long task must not carry hour-old busyness into its next hop.
   */
  readonly worldDigest?: () => Promise<string>;
}

export async function buildStepContext(input: ContextInput): Promise<StepContext> {
  const blocks = await coreMemoryBlocksFor(input.pool, input.agentId).catch(() => []);
  const playbooks = await playbooksForZone(input.pool, input.zoneId).catch(() => []);
  /*
   * Only the skills this task actually borrowed.
   *
   * The whole verified library used to be stuffed into slot 2, so every task
   * carried every skill in full — exponentially wrong as the library grows, and
   * it turned slot 2 (a per-task allowance) into a global dump. `borrow_skill`
   * already returns the body to the caller; this reads back the ones recorded
   * for this task so a resumed task still has what it asked for.
   */
  const skills = await borrowedSkillsForTask(input.pool, input.taskId).catch(() => []);
  const checkpoint = await latestCheckpoint(input.pool, input.taskId).catch(() => null);
  const pendingOps = await pendingCoreMemOpsFor(input.pool, input.taskId).catch(() => []);
  /*
   * The two slot halves that were declared and never fed.
   *
   * Slot 3 has a "linked archive summaries" section and slot 6 a
   * "[WAKEUP_EVENTS]" section; both rendered empty on every step because nothing
   * queried for them, even though the rows were already in the database. A
   * failure here must not cost the task its context, so each falls back to [].
   */
  const archiveSummaries = await archiveSummariesForZone(input.pool, input.zoneId).catch(() => []);
  const wakeupEvents = await wakeupEventsForTask(input.pool, input.agentId, input.taskId).catch(
    () => [],
  );

  const memoryBlocks: CoreMemoryBlock[] = [];
  for (const row of blocks) {
    memoryBlocks.push(toCoreMemoryBlock(row, input.agentId));
  }

  const playbookCards: PlaybookCardInput[] = [];
  for (const row of playbooks) {
    playbookCards.push(toPlaybookCard(row));
  }

  const borrowed = [];
  for (const row of skills) {
    borrowed.push(toBorrowedSkill(row));
  }

  const directiveText = normalizeDirectives(checkpoint?.pending_user_directives);
  const roleText = await resolveRolePrompt(input.pool, input.role);
  const compacted = checkpoint?.compacted_summary;
  const keyFacts = checkpoint?.key_facts_json;

  const persistedTurns: PersistedTurn[] = Array.isArray(checkpoint?.recent_raw_turns_json)
    ? (checkpoint!.recent_raw_turns_json as PersistedTurn[])
    : [];

  const worldDigestText = input.worldDigest
    ? await input.worldDigest().catch(() => '')
    : '';

  const assembled = assembleAgentContext({
    role: input.role as AgentRole,
    physicalContextLimit: input.physicalContextLimit ?? DEFAULT_PHYSICAL_CONTEXT_LIMIT,
    tools: modelToolsToZoneTools(input.tools),
    rolePromptText: roleText,
    coreMemoryBlocks: memoryBlocks,
    borrowedSkills: borrowed,
    playbooks: playbookCards,
    recentRawTurns: persistedTurns,
    taskObjective: input.objective,
    ...(compacted ? { compactedSummary: compacted } : {}),
    ...(directiveText.length > 0 ? { userDirectives: directiveText } : {}),
    ...(worldDigestText ? { worldDigestText } : {}),
    ...(pendingOps.length > 0
      ? { pendingCoreMemOps: pendingOps as unknown as readonly PendingCoreMemOp[] }
      : {}),
    ...(keyFacts && typeof keyFacts === 'object' && Object.keys(keyFacts).length > 0
      ? { keyFacts: keyFacts as Record<string, unknown> }
      : {}),
    ...(archiveSummaries.length > 0 ? { archiveSummaries } : {}),
    ...(wakeupEvents.length > 0 ? { wakeupEvents } : {}),
    ownerTimezone: input.ownerTimezone,
  });

  // Remember which cards went in, so the reviewer's verdict can score them.
  if (assembled.injectedPlaybookIds.length > 0) {
    await recordInjectedPlaybooks(
      input.pool,
      input.taskId,
      stepIdempotencyKey(input.taskId, 0),
      assembled.injectedPlaybookIds,
    ).catch(() => undefined);
  }

  const memories = await recallMemories(input);
  const edges = await recallEntityEdges(input);
  const messages = [...assembled.systemPromptMessages];
  if (memories.length > 0) {
    messages.push(['[LONG_TERM_MEMORY]', ...memories].join('\n'));
  }
  /*
   * Established relationships, stated as active facts.
   *
   * Without this block table 21 was write-only: the extractor recorded that
   * "owner — prefers → concise reports" and no later hop could ever see it, so
   * the town kept re-deriving preferences it already knew.
   */
  if (edges.length > 0) {
    messages.push(['[KNOWN_RELATIONSHIPS]', ...edges.map((e) => `- ${e}`)].join('\n'));
  }

  return {
    systemPromptMessages: messages,
    injectedPlaybookIds: assembled.injectedPlaybookIds,
    /*
     * Legalised on the way out as well as in.
     *
     * A checkpoint written before the write-side fix can still start with an orphan
     * `tool` message, and replaying one costs the whole request: the provider answers
     * `400 Invalid request` and the run dies at hop 0 with nothing in the log about the
     * real cause.
     */
    recentTurns: ensureReasoningField(
      legalizeTurns(assembled.slots.slot5RecentRawTurns as readonly PersistedTurn[]),
    ),
    compactionDue: assembled.shouldTriggerCompaction,
  };
}

/**
 * Pulls the agent's own long-term memories plus the public knowledge base.
 *
 * Every settle already spent a model call writing `memories`; nothing ever read
 * them back, so the table grew without ever changing a prompt. The block goes at
 * the end of the system messages (slot 6 tail) so slot 1 stays byte-stable and
 * the prefix cache still hits.
 */
async function recallMemories(input: ContextInput): Promise<string[]> {
  if (!input.memorySearch) return [];

  const namespace = memoryNamespaceFor(input.agentId, input.role, input.zoneId);
  const namespaces = namespace === 'kb:public' ? [namespace] : [namespace, 'kb:public'];
  const queryText = input.objective.slice(0, 400);
  const queryEmbedding = input.embedQuery
    ? await input.embedQuery(queryText).catch(() => null)
    : null;

  const lines: string[] = [];
  for (const ns of namespaces) {
    const res = await input.memorySearch
      .searchMemories({
        namespace: ns,
        queryText,
        activeEmbeddingDim: input.activeEmbeddingDim ?? null,
        ...(queryEmbedding ? { queryEmbedding } : {}),
        limit: MEMORY_RECALL_LIMIT,
      })
      .catch(() => null);
    if (!res) continue;
    for (const hit of res.results) {
      lines.push(`- [${hit.category}] ${hit.content}`);
    }
  }

  return lines.slice(0, MEMORY_RECALL_LIMIT * 2);
}

/**
 * Pulls the agent's own active relationship edges, newest first.
 *
 * These are the durable "who owns / uses / prefers what" statements extracted
 * when a task settled. They go into slot 6 as a compact list: a future step
 * needs them to avoid contradicting an established fact, and until now nothing
 * read table 21 at all.
 */
async function recallEntityEdges(input: ContextInput): Promise<string[]> {
  const namespace = memoryNamespaceFor(input.agentId, input.role, input.zoneId);
  const res = await input.pool
    .query<{ subject_entity: string; predicate: string; object_entity: string }>(
      'SELECT subject_entity, predicate, object_entity FROM memory_entity_edges WHERE namespace = $1 AND invalidated_at IS NULL ORDER BY valid_from DESC LIMIT 12',
      [namespace],
    )
    .catch(() => null);
  if (!res) return [];
  return res.rows.map((r) => `${r.subject_entity} — ${r.predicate} → ${r.object_entity}`);
}

/** Reads the role master prompt from the templates table, with a fallback. */
async function resolveRolePrompt(pool: Pool, role: string): Promise<string> {
  const specific = await rolePrompt(pool, rolePromptKey(role)).catch(() => null);
  if (specific) return specific;

  const fallback = await rolePrompt(pool, 'role:WORKER_NPC').catch(() => null);
  if (fallback) return fallback;
  return defaultRolePrompt(role);
}
