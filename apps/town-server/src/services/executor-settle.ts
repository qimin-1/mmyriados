import { recordTaskSettlementV72 } from './v72-engine-hooks.js';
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
import { upsertWorkerDossier } from './worker-dossier.js';
import { summaryReportsBlocked } from './reviewer-runner.js';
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
  /*
   * Three-way token split, when the loop measured it.
   *
   * Absent means "not measured" and the row falls back to the total in `prompt_tokens`,
   * which is what every path did before. Present means the real numbers.
   */
  readonly tokenSplit?: {
    readonly promptTokens: number;
    readonly thinkingTokens: number;
    readonly outputTokens: number;
  };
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

/** How many blocked reworks a task may have before it is parked for a person. */
export const MAX_UNREVIEWED_REWORKS = 3;

export interface UnreviewedBlockDeps {
  readonly pool: Pool;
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
  readonly releaseAgent: (pool: Pool, agentId: string) => Promise<void>;
  readonly reportDegraded: (detail: string) => void;
}

/**
 * A task with no reviewer whose worker reports a block.
 *
 * It must not self-complete, and the escalation must be a directive the
 * dispatcher can actually deliver — the old payload had no `directiveText`, so
 * `onUserDirective` dropped it as empty and nobody ever saw the report.
 */
export type UnreviewedBlockCause = 'BLOCKED_REPORT' | 'EMPTY_OBJECTIVE';

export async function parkUnreviewedBlocked(
  deps: UnreviewedBlockDeps,
  input: {
    taskId: string;
    agentId: string;
    replyText: string;
    reworkCount: number;
    cause?: UnreviewedBlockCause;
  },
): Promise<void> {
  const attempt = input.reworkCount + 1;
  const parked = attempt >= MAX_UNREVIEWED_REWORKS;
  const why =
    (input.cause ?? 'BLOCKED_REPORT') === 'EMPTY_OBJECTIVE'
      ? '目标为空 {}，无法安全执行'
      : '报告无法完成';
  const detail = input.replyText.trim().length > 0 ? `：${input.replyText.slice(0, 300)}` : '。';
  await deps.pool.query(
    `UPDATE tasks
        SET status = $3,
            rework_count = rework_count + 1,
            objective_spec = COALESCE(objective_spec, '{}'::jsonb)
                             || jsonb_build_object('lastBlockedReport', $2::text)
                             || CASE WHEN $3 = 'SUSPENDED_HUMAN_ASSIST'
                                     THEN jsonb_build_object('parkedReason', 'UNREVIEWED_BLOCKED')
                                     ELSE '{}'::jsonb END
      WHERE task_id = $1`,
    [input.taskId, input.replyText.slice(0, 500), parked ? 'SUSPENDED_HUMAN_ASSIST' : 'QUEUED'],
  );
  await deps.eventQueue.enqueueEvent(deps.pool, {
    eventType: 'USER_DIRECTIVE',
    targetAgentId: 'mayor',
    priority: 90,
    payload: {
      taskId: input.taskId,
      kind: 'UNREVIEWED_BLOCKED',
      directiveText:
        `【无质检阻塞】任务 ${input.taskId}（第 ${attempt} 次）${why}${detail}` +
        `请审查目标${parked ? '；已转人工挂起' : '；已退回重做'}。`,
    },
  });
  // The worker said it cannot do this task; do not keep it parked on nothing.
  await deps.releaseAgent(deps.pool, input.agentId);
  deps.reportDegraded(
    parked
      ? 'no reviewer, worker blocked, rework cap reached: task parked for human assist'
      : 'no reviewer and the worker reported a block; task returned for rework instead of completed',
  );
}

/** True when a task carries no objective at all: `{}` cannot be executed by anyone. */
export async function objectiveSpecIsEmpty(pool: Pool, taskId: string): Promise<boolean> {
  const res = await pool.query<{ objective_spec: unknown }>(
    'SELECT objective_spec FROM tasks WHERE task_id = $1',
    [taskId],
  );
  const spec = res.rows[0]?.objective_spec;
  if (spec === null || spec === undefined) return true;
  if (typeof spec !== 'object' || Array.isArray(spec)) return false;
  return Object.keys(spec as Record<string, unknown>).length === 0;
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
      /*
       * The real split when the loop measured one; the total as a fallback otherwise.
       *
       * Putting the run's whole total into `prompt_tokens` reads as "the model generated
       * nothing", which is worse than the honest fallback of one number and two zeros.
       */
      metrics: input.tokenSplit
        ? {
            durationMs: input.durationMs ?? 0,
            promptTokens: input.tokenSplit.promptTokens,
            thinkingTokens: input.tokenSplit.thinkingTokens,
            outputTokens: input.tokenSplit.outputTokens,
          }
        : {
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
  } else {
    /*
     * A worker keeps a notebook, not a fact sheet.
     *
     * The `else` was missing, so a management settlement wrote both a fact batch and a worker
     * note — two records of one event. The note belongs to the roles that have nothing else.
     */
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

    /*
     * The worker's own volume in the archive tree.
     *
     * `archive_dossier_nodes` had 18 rows from 9 December: no settlement path ever wrote a
     * worker's third-level specialty volume, so the archive could not answer "what does this
     * worker do" at all. `memories` holds the content; this is the entry that makes the worker
     * findable.
     */
    await upsertWorkerDossier(input.pool, {
      agentId: input.agentId,
      zoneId: input.zoneId,
      taskTitle: input.taskTitle,
      replyText: input.replyText,
    }).catch((err: unknown) => {
      input.reportDegraded(
        'worker dossier failed: ' + (err instanceof Error ? err.message.slice(0, 120) : 'error'),
      );
      return undefined;
    });
  }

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

  /*
   * A task with no reviewer used to self-close unconditionally.
   *
   * Measured: task `1f77d471` answered "当前任务目标为空 '{}'…无法安全执行；我未进行任何操作。"
   * and was marked COMPLETED 11ms later, because `reviewerAgentId` was null and this branch
   * called `completeTask`. A worker saying it could not do the work is not a completion —
   * with no reviewer to overrule it, its own report is the only evidence there is.
   */
  if (!input.reviewerAgentId) {
    const blocked = summaryReportsBlocked(`summary=${input.replyText}`);
    // The second half of RW-2.2: an objective of `{}` cannot be executed whether or
    // not the worker's wording happens to match the signal list.
    const emptyObjective = blocked ? false : await objectiveSpecIsEmpty(input.pool, input.taskId);
    if (blocked || emptyObjective) {
      await parkUnreviewedBlocked(
        {
          pool: input.pool,
          eventQueue: input.eventQueue,
          releaseAgent,
          reportDegraded: input.reportDegraded,
        },
        {
          taskId: input.taskId,
          agentId: input.agentId,
          replyText: input.replyText,
          reworkCount: input.reworkCount,
          cause: emptyObjective ? 'EMPTY_OBJECTIVE' : 'BLOCKED_REPORT',
        },
      );
      return;
    }
  }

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
  await recordTaskSettlementV72(input.pool, { taskId: input.taskId, verdict: 'PASS', reviewerId: input.agentId, summary: 'self-closed task' });
  /*
   * A concierge errand delegated to an agent closes when that task completes.
   * Without this sync the item stayed DELEGATED with a finished linked task,
   * and the owner's list never learned the errand was done.
   */
  await input.pool
    .query(
      `UPDATE life_concierge_items
          SET status = 'DONE',
              version = COALESCE(version, 1) + 1,
              updated_at = NOW()
        WHERE linked_task_id = $1 AND status = 'DELEGATED'`,
      [input.taskId],
    )
    .catch(() => undefined);
  await releaseAgent(input.pool, input.agentId);
}
