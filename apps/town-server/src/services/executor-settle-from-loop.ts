/**
 * Settlement entry point for the loop.
 *
 * Wraps `settleTaskStep` with a pre-built argument object so the loop itself only
 * makes one call. This is also the place where the degraded-memory alert is
 * wired, keeping the loop free of alert-shape knowledge.
 */
import type { Pool } from 'pg';

import { settleTaskStep } from './executor-settle.js';
import type { AgentIdentityRow, TaskIdentityRow } from './task-executor-repo.js';

export interface SettleFromLoopInput {
  readonly pool: Pool;
  readonly task: TaskIdentityRow;
  readonly agent: AgentIdentityRow;
  readonly agentRole: string;
  readonly replyText: string;
  readonly tokensUsed: number;
  /** Wall-clock time the loop held the agent, for the activation row. */
  readonly durationMs?: number;
  /** The loop's measured three-way token split. */
  readonly tokenSplit?: { promptTokens: number; thinkingTokens: number; outputTokens: number };
  readonly scrubber: { scrub(value: string): string };
  readonly factExtractor: {
    extractAndApply(input: {
      namespace: string;
      conversationExcerpt: string;
    }): Promise<unknown>;
  };
  readonly eventQueue: {
    enqueueEvent(
      pool: Pool,
      frame: {
        eventType: string;
        targetAgentId?: string;
        priority?: number;
        payload: Record<string, unknown>;
      },
    ): Promise<{ eventId: string | number }>;
  };
  readonly alert: (reason: string) => void;
}

/** Settles a task after a completed loop, routing it to review or to completion. */
export async function settleFromLoop(input: SettleFromLoopInput): Promise<void> {
  const scrubber = input.scrubber;
  const factExtractor = input.factExtractor;
  const eventQueue = input.eventQueue;
  const alert = input.alert;

  return settleTaskStep({
    pool: input.pool,
    taskId: input.task.task_id,
    taskTitle: input.task.title,
    reviewerAgentId: input.task.reviewer_agent_id,
    reworkCount: input.task.rework_count,
    zoneId: input.task.target_zone_id,
    agentId: input.agent.agent_id,
    agentRole: input.agentRole,
    replyText: input.replyText,
    tokensUsed: input.tokensUsed,
    ...(typeof input.durationMs === 'number' ? { durationMs: input.durationMs } : {}),
    ...(input.tokenSplit ? { tokenSplit: input.tokenSplit } : {}),
    scrubber,
    factExtractor,
    eventQueue,
    reportDegraded: (detail: string) => {
      alert('memory extraction degraded: ' + detail);
    },
  });
}
