/**
 * Row-to-domain mappers.
 *
 * The database column names appear in exactly one module so the rest of the code
 * deals in camelCase fields, and so a column rename is a one-file change.
 * Statements live in `task-executor-repo.ts`.
 */
import type { CoreMemoryBlock } from '@ai-town/memory-engine';
import type { PlaybookCardInput } from '@ai-town/memory-engine';

export interface CoreMemoryRow {
  block_label: string;
  block_content: string;
  max_tokens: number;
}

export interface PlaybookRow {
  playbook_id: string;
  when_scenario: string;
  pitfall_warning: string;
  proven_solution: string;
  confidence_score: string | number;
  is_pinned_iron_law: boolean;
}

export interface SkillRow {
  skill_id: string;
  display_name: string;
  full_skill_markdown: string;
}

/** Maps a stored core memory row into the memory-engine block shape. */
export function toCoreMemoryBlock(row: CoreMemoryRow, agentId: string): CoreMemoryBlock {
  return {
    agentId,
    blockLabel: row.block_label,
    blockContent: row.block_content,
    maxTokens: Number(row.max_tokens),
  };
}

/** Maps a stored playbook row into the pre-task injection card shape. */
export function toPlaybookCard(row: PlaybookRow): PlaybookCardInput {
  return {
    playbookId: row.playbook_id,
    whenScenario: row.when_scenario,
    pitfallWarning: row.pitfall_warning,
    provenSolution: row.proven_solution,
    confidenceScore: Number(row.confidence_score),
    isPinnedIronLaw: row.is_pinned_iron_law,
  };
}

/** Maps a verified skill row into the borrowed-skill context shape. */
export function toBorrowedSkill(row: SkillRow): {
  skillId: string;
  displayName: string;
  markdown: string;
} {
  return {
    skillId: row.skill_id,
    displayName: row.display_name,
    markdown: row.full_skill_markdown,
  };
}
