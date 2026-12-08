/**
 * Settlement for one task: checkpoint, activation log, memory extraction,
 * and routing to a reviewer.
 *
 * Separated from the loop so the "what did we record" concern can be read on its
 * own, and so the loop file stays small.
 */
import type { Pool } from 'pg';

import { CoreMemoryService } from '@ai-town/memory-engine';

import {
  completeTask,
  logActivation,
  markAgentVerifyPending,
  releaseAgent,
  settleTask,
  upsertCheckpoint,
} from './task-executor-repo.js';
import {
  conversationExcerpt,
  memoryNamespaceFor,
  stepIdempotencyKey,
} from './task-executor-support.js';

export interface SettleInput {
  readonly pool: Pool;
  readonly taskId: string;
  readonly taskTitle: string;
  readonly reviewerAgentId: string | null;
  readonly reworkCount: number;
  readonly zoneId: string;
  readonly agentId: string;
  readonly agentRole: string;
  readonly replyText: string;
  readonly tokensUsed: number;
  readonly scrubber: { scrub(input: string): string };
  readonly factExtractor: {
    extractAndApply(input: {
      namespace: string;
      conversationExcerpt: string;
    }): Promise<unknown>;
  };
  readonly eventQueue: {
    enqueueEvent(
      pool: Pool,
      input: {
        eventType: string;
        targetAgentId?: string;
        priority?: number;
        payload: Record<string, unknown>;
      },
    ): Promise<{ eventId: string | number }>;
  };
  readonly reportDegraded: (detail: string) => void;
}

export async function settleTaskStep(input: SettleInput): Promise<void> {
  await settleTask(input.pool, input.taskId, input.tokensUsed);
  await markAgentVerifyPending(input.pool, input.agentId);

  // Checkpoint so a reviewer and a resumed task both see what happened.
  await upsertCheckpoint(
    input.pool,
    input.taskId,
    input.reworkCount,
    input.replyText.slice(0, 4000),
    stepIdempotencyKey(input.taskId, input.reworkCount),
  );

  await logActivation(
    input.pool,
    input.agentId,
    input.taskId,
    input.replyText.slice(0, 500),
    { agentRole: input.agentRole, zoneId: input.zoneId },
  );

  // Long-term memory growth: this is what makes the memories table non-empty.
  const namespace = memoryNamespaceFor(input.agentId, input.agentRole, input.zoneId);
  const excerpt = conversationExcerpt(input.taskTitle, input.replyText).slice(0, 3000);
  await input.factExtractor
    .extractAndApply({ namespace, conversationExcerpt: input.scrubber.scrub(excerpt) })
    .catch((err: unknown) => {
      input.reportDegraded(err instanceof Error ? err.message.slice(0, 160) : 'error');
      return undefined;
    });

  // Core memory edits made during the loop were staged, never applied, so slot 1
  // stayed byte-identical and the prefix cache survived the whole task. Flush
  // them now that no further hop will reuse the prefix (spec §3.3 rule 2).
  await new CoreMemoryService(input.pool)
    .flushPendingOps(input.taskId, input.agentId)
    .catch((err: unknown) => {
      input.reportDegraded(
        'core memory flush failed: ' +
          (err instanceof Error ? err.message.slice(0, 120) : 'error'),
      );
      return undefined;
    });

  // Route to a reviewer, or self-close when the task has none.
  if (input.reviewerAgentId) {
    await input.eventQueue.enqueueEvent(input.pool, {
      eventType: 'REVIEW_REQUEST',
      targetAgentId: input.reviewerAgentId,
      priority: 90,
      payload: { taskId: input.taskId },
    });
    return;
  }

  await completeTask(input.pool, input.taskId);
  await releaseAgent(input.pool, input.agentId);
}
