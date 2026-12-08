/**
 * Context assembly for one task step.
 *
 * Six slots, in a fixed order, built entirely from data the town already has:
 * core memory, borrowed skills, pre-task playbooks, the objective, and the
 * dynamic tail. Slot 1 is byte-stable across turns, which is what lets the
 * upstream prefix cache hit.
 */
import { assembleAgentContext, type CoreMemoryBlock, type PlaybookCardInput } from '@ai-town/memory-engine';
import type { ToolDefinition } from '@ai-town/model-router';
import { modelToolsToZoneTools } from './executor-tool-shapes.js';
import type { AgentRole } from '@ai-town/shared-types';
import type { Pool } from 'pg';

import { toBorrowedSkill, toCoreMemoryBlock, toPlaybookCard } from './executor-mappers.js';
import { recordInjectedPlaybooks } from './tool-repo-memory.js';
import {
  coreMemoryBlocksFor,
  latestCheckpoint,
  playbooksForZone,
  rolePrompt,
  verifiedSkills,
} from './task-executor-repo.js';
import {
  defaultRolePrompt,
  normalizeDirectives,
  rolePromptKey,
  stepIdempotencyKey,
} from './task-executor-support.js';

export interface StepContext {
  /** Six assembled prompt slots. */
  readonly systemPromptMessages: readonly string[];
  /** Playbook ids that made it into slot 3, so settlement can score them. */
  readonly injectedPlaybookIds: readonly string[];
}

/** Physical context window assumed when the endpoint does not declare one. */
const DEFAULT_PHYSICAL_CONTEXT_LIMIT = 128_000;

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
}

export async function buildStepContext(input: ContextInput): Promise<StepContext> {
  const blocks = await coreMemoryBlocksFor(input.pool, input.agentId).catch(() => []);
  const playbooks = await playbooksForZone(input.pool, input.zoneId).catch(() => []);
  const skills = await verifiedSkills(input.pool).catch(() => []);
  const checkpoint = await latestCheckpoint(input.pool, input.taskId).catch(() => null);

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

  const assembled = assembleAgentContext({
    role: input.role as AgentRole,
    physicalContextLimit: DEFAULT_PHYSICAL_CONTEXT_LIMIT,
    tools: modelToolsToZoneTools(input.tools),
    rolePromptText: roleText,
    coreMemoryBlocks: memoryBlocks,
    borrowedSkills: borrowed,
    playbooks: playbookCards,
    taskObjective: input.objective,
    ...(compacted ? { compactedSummary: compacted } : {}),
    ...(directiveText.length > 0 ? { userDirectives: directiveText } : {}),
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

  return {
    systemPromptMessages: assembled.systemPromptMessages,
    injectedPlaybookIds: assembled.injectedPlaybookIds,
  };
}

/** Reads the role master prompt from the templates table, with a fallback. */
async function resolveRolePrompt(pool: Pool, role: string): Promise<string> {
  const specific = await rolePrompt(pool, rolePromptKey(role)).catch(() => null);
  if (specific) return specific;

  const fallback = await rolePrompt(pool, 'role:WORKER_NPC').catch(() => null);
  if (fallback) return fallback;
  return defaultRolePrompt(role);
}
