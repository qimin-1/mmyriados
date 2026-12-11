/**
 * Re-dispatches tasks that sit in QUEUED with nothing to run them.
 *
 * The boot-time recovery sweep already looks for this shape, but it runs once. A task
 * that reaches QUEUED *after* boot has no periodic consumer at all: the event queue
 * only delivers events that exist, and a QUEUED row without one is invisible.
 *
 * Measured live: after fixing the async-parent wake to enqueue its dispatch, a
 * planted row sat in QUEUED with zero events for seventy seconds across a ticker
 * interval — nothing noticed. The same gap explains how the earlier wake bug stayed
 * hidden: the restart that verified it also ran boot recovery.
 *
 * Two states are excluded on purpose:
 *   * `objective_spec->>'parkedReason'` — a model-parked task is waiting for a
 *     condition, not for an event, and re-dispatching it would spin;
 *   * a task with no assigned agent — `runTask` reports "no assigned agent" and
 *     returns, so a dispatch only burns a retry. The boot sweep closes those as
 *     FAILED_ESCALATED; this pass leaves them for that verdict rather than
 *     producing a hot loop.
 */
import type { Pool } from 'pg';

export interface QueuedSweepResult {
  /** Tasks a dispatch was queued for. */
  readonly redispatched: number;
}

/** Rows handled per tick; a bigger backlog drains over several minutes. */
const BATCH = 25;

/**
 * A task must have been QUEUED this long before it is re-dispatched.
 *
 * Long enough that a task which is *about* to be enqueued by its creator is not
 * double-dispatched by this sweep — the creator writes the status and the event in
 * sequence, and a sweep landing between the two would add a second dispatch.
 */
export const QUEUED_GRACE_SECONDS = 120;

export async function redispatchStrandedQueuedTasks(
  pool: Pool,
  options: { graceSeconds?: number; limit?: number } = {},
): Promise<QueuedSweepResult> {
  const graceSeconds = options.graceSeconds ?? QUEUED_GRACE_SECONDS;
  const limit = options.limit ?? BATCH;

  /*
   * The candidate set and the insert are one statement so a row cannot be picked
   * twice by two overlapping ticks: the INSERT selects only rows that still have no
   * covering event, and the event it writes becomes that covering event.
   *
   * `created_at` is the only age column the tasks table has; a task re-queued later
   * looks older than it is, which errs toward dispatching sooner rather than never.
   */
  const inserted = await pool.query<{ task_id: string }>(
    `INSERT INTO event_queue (event_type, target_agent_id, priority, payload_json)
     SELECT 'TASK_DISPATCH', t.assigned_agent_id, 85,
            jsonb_build_object(
              'taskId', t.task_id,
              'targetZoneId', t.target_zone_id,
              'fromQueuedSweep', TRUE
            )
       FROM tasks t
      WHERE t.status = 'QUEUED'
        AND t.assigned_agent_id IS NOT NULL
        AND COALESCE(t.objective_spec->>'parkedReason', '') = ''
        AND t.created_at <= NOW() - ($1 * INTERVAL '1 second')
        AND NOT EXISTS (
          SELECT 1 FROM event_queue eq
           WHERE eq.status IN ('PENDING', 'PROCESSING')
             AND (eq.payload_json->>'taskId' = t.task_id::text
                  OR eq.coalesce_key = t.task_id::text)
        )
      ORDER BY t.priority DESC, t.created_at ASC
      LIMIT $2::int
     RETURNING payload_json->>'taskId' AS task_id`,
    [graceSeconds, limit],
  );

  return { redispatched: inserted.rowCount ?? 0 };
}
