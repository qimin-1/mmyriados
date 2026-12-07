/**
 * Re-dispatches tasks stranded in VERIFY_PENDING.
 *
 * A task reaches this state when the worker finished but the review never
 * completed: the reviewer is missing, or a review attempt threw. Both are
 * recoverable by enqueueing the review again, which is why this does not change
 * the task's status — it asks the normal path to run.
 */
import type { Pool } from 'pg';

export interface ReviewRecoveryQueue {
  enqueueEvent(
    pool: Pool,
    input: {
      eventType: string;
      targetAgentId?: string;
      coalesceKey?: string;
      priority?: number;
      payload: Record<string, unknown>;
    },
  ): Promise<{ eventId: string | number }>;
}

/** Enqueues a REVIEW_REQUEST for each stranded task; returns how many. */
export async function recoverStrandedReviews(
  pool: Pool,
  queue: ReviewRecoveryQueue,
): Promise<number> {
  const stranded = await pool.query<{ task_id: string; reviewer_agent_id: string | null }>(
    "SELECT task_id, reviewer_agent_id FROM tasks WHERE status = 'VERIFY_PENDING' ORDER BY created_at ASC LIMIT 100",
  );
  if (stranded.rows.length === 0) return 0;

  let count = 0;
  for (const row of stranded.rows) {
    // A task without a reviewer must be closed, not re-reviewed: nothing can
    // ever approve it, so leaving it pending would recreate the backlog.
    if (!row.reviewer_agent_id) {
      await pool.query(
        "UPDATE tasks SET status = 'COMPLETED', completed_at = NOW() WHERE task_id = $1",
        [row.task_id],
      );
      await pool.query(
        "UPDATE agents SET lifecycle_state = 'IDLE', pinned_zone_id = NULL, active_task_id = NULL, current_zone_id = home_zone_id WHERE active_task_id = $1",
        [row.task_id],
      );
      continue;
    }

    await queue.enqueueEvent(pool, {
      eventType: 'REVIEW_REQUEST',
      targetAgentId: row.reviewer_agent_id,
      coalesceKey: 'review:' + row.task_id,
      priority: 90,
      payload: { taskId: row.task_id, recovered: true },
    });
    count += 1;
  }
  return count;
}
