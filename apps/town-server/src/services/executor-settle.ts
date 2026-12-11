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
import { recordWorkerNote } from './memory-routing-store.js';
import { shouldExtractFacts, workerNoteFrom } from './memory-routing.js';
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
  /** Wall-clock time the loop held the agent, for the activation row. */
  readonly durationMs?: number;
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

  /*
   * The activation row now carries what the loop actually spent.
   *
   * `tokensUsed` is the loop's own accumulated total; the split between prompt and output
   * is not available at this level, so it is attributed where the provider's usage block
   * is (see `metricsFromUsage`) and only the total is used here.
   */
  await logActivation(
    input.pool,
    input.agentId,
    input.taskId,
    input.replyText.slice(0, 500),
    {
      agentRole: input.agentRole,
      zoneId: input.zoneId,
      metrics: {
        durationMs: input.durationMs ?? 0,
        promptTokens: Math.max(0, Math.round(input.tokensUsed)),
        thinkingTokens: 0,
        outputTokens: 0,
      },
    },
  );

  /*
   * Long-term memory, split by role.
   *
   * `agent:worker-1` held 67 fragments while `mem:mayor:global` held none: every role ran
   * the same extractor, so a worker's debugging chatter became durable facts while the
   * mayor — the only role whose decisions span zones — wrote nothing. A worker's own
   * note is still kept, under its own namespace, because that is what a later task
   * matches against; it just does not go into the town's factual memory.
   */
  const namespace = memoryNamespaceFor(input.agentId, input.agentRole, input.zoneId);
  const excerpt = conversationExcerpt(input.taskTitle, input.replyText).slice(0, 3000);
  if (shouldExtractFacts(input.agentRole)) {
    await input.factExtractor
      .extractAndApply({ namespace, conversationExcerpt: input.scrubber.scrub(excerpt) })
      .catch((err: unknown) => {
        input.reportDegraded(err instanceof Error ? err.message.slice(0, 160) : 'error');
        return undefined;
      });
  }
  await recordWorkerNote(
    input.pool,
    namespace,
    workerNoteFrom(input.taskTitle, input.replyText),
    input.taskId,
    input.agentId,
  ).catch((err: unknown) => {
    input.reportDegraded(
      'worker note failed: ' + (err instanceof Error ? err.message.slice(0, 120) : 'error'),
    );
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
