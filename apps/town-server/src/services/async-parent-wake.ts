/**
 * Wakes a parent task waiting on a child that has finished.
 *
 * `register_async_job` lets an agent park itself on a job reference while it waits
 * for something else to finish — usually a child task it just dispatched. Nothing
 * ever notified it: the child reached COMPLETED or FAILED_ESCALATED and no code path
 * looked for a parent pointing at it, so `foundry-architect` and `sentinel` sat in
 * WAITING_ASYNC holding their slot while the work they waited for had been done for
 * hours. Measured live: five parked tasks, four of their children already terminal.
 *
 * Two reference shapes exist because two call styles exist:
 *
 *   * `register_async_job('<taskId>')` — an agent parking on a child task;
 *   * `register_async_job('heal-l3-repair:<taskId>')` — the L3 repair path, which
 *     prefixes the kind so the job can be told apart from a plain task wait.
 *
 * Both are matched, because both mean "wake me when this id finishes".
 */
import type { Pool } from 'pg';

export interface WakeResult {
  /** Parent tasks put back in the queue. */
  readonly woken: number;
}

/**
 * The job references that mean "waiting for task `$1`".
 *
 * Kept as one expression so the two enqueue sites and the sweep agree on it; a
 * third prefix added later only has to change this line.
 */
const JOB_REFS_FOR_TASK = "($1::text, 'heal-l3-repair:' || $1::text)";

/**
 * Re-queues every WAITING_ASYNC parent whose child has reached a terminal state.
 *
 * Called from the terminal-status writers and from the maintenance ticker: the
 * writers catch it at the moment it happens, the ticker catches anything a crash
 * between the two would have missed.
 */
export async function wakeAsyncParentsOfTerminalTask(
  pool: Pool,
  childTaskId: string,
  options: { note?: string } = {},
): Promise<WakeResult> {
  /*
   * One statement: find the parents, move them to QUEUED, and hand back the rows
   * that were moved so the caller can enqueue a dispatch per parent. Doing the
   * status write and the selection together is what keeps two sweepers from both
   * waking the same parent.
   */
  /*
   * One statement: the parents move to QUEUED and their dispatches are inserted from
   * the rows the UPDATE returns.
   *
   * Split in two, a failure between them left the task QUEUED with nothing to run it —
   * the state the wake exists to end. The dispatcher's own sweeps recover that shape,
   * but recovery takes a minute and this costs nothing to prevent.
   */
  const parents = await pool.query<{ task_id: string }>(
    `WITH woken AS (
       UPDATE tasks p
          SET status = 'QUEUED',
              objective_spec = COALESCE(p.objective_spec, '{}'::jsonb)
                || jsonb_build_object(
                     'asyncJobFinished', $2::text,
                     'asyncJobNote', COALESCE($3::text, '')
                   )
         FROM task_checkpoints tc
        WHERE tc.task_id = p.task_id
          AND p.status = 'WAITING_ASYNC'
          AND tc.pending_async_job_ref IN ${JOB_REFS_FOR_TASK}
        RETURNING p.task_id, p.target_zone_id, p.assigned_agent_id
     ), queued AS (
       INSERT INTO event_queue (event_type, target_agent_id, priority, payload_json)
       SELECT 'TASK_DISPATCH', woken.assigned_agent_id, 95,
              jsonb_build_object(
                'taskId', woken.task_id,
                'targetZoneId', woken.target_zone_id,
                'fromAsyncParentWake', TRUE,
                'note', COALESCE($3::text, 'async job finished')
              )
         FROM woken
       RETURNING 1
     )
     SELECT task_id FROM woken`,
    [childTaskId, childTaskId, options.note ?? null],
  );

  return { woken: parents.rowCount ?? 0 };
}

/**
 * Finds parents whose job reference points at something that will never finish.
 *
 * The case that motivated this: `5f1be030` was FAILED_ESCALATED while its parent
 * still held a WAITING_ASYNC slot, and a `heal-l3-repair:` reference named a task
 * that had already completed. Neither is a live wait, and both keep an agent out of
 * the roster forever.
 *
 * "Will never finish" is decided by the child's own status, not by a timer: a task
 * in QUEUED/RUNNING/VERIFY_PENDING/WAITING_ASYNC is still going somewhere, and one
 * that does not exist at all is equally dead.
 */
export async function sweepOrphanedAsyncParents(
  pool: Pool,
  limit = 50,
): Promise<WakeResult & { released: number }> {
  /*
   * Both reference shapes are covered, and a self-reference counts as dead.
   *
   * A task cannot wait for its own completion: the sweep looks up the referenced task,
   * finds it not terminal (it is the task doing the waiting) and skips it forever.
   * Measured live on `e1048e48`, which had its own task id as its job reference. The
   * tool now refuses to create that state; this wakes rows already in it.
   */
  const parents = await pool.query<{ task_id: string }>(
    `WITH swept AS (
       UPDATE tasks p
        SET status = 'QUEUED',
            objective_spec = COALESCE(p.objective_spec, '{}'::jsonb)
              || jsonb_build_object(
                   'asyncJobOrphanSwept', TRUE,
                   'asyncJobNote', 'waiting job reached a terminal state or vanished'
                 )
       FROM task_checkpoints tc
      WHERE tc.task_id = p.task_id
        AND p.status = 'WAITING_ASYNC'
        AND tc.pending_async_job_ref IS NOT NULL
        AND p.task_id IN (
          /*
           * The row cap lives in a subquery because PostgreSQL has no LIMIT on
           * UPDATE — the first version put it at the end of the statement, the
           * server rejected the syntax, and the caller's catch turned that into a
           * silent zero every tick.
           */
          SELECT p2.task_id
            FROM tasks p2
            JOIN task_checkpoints tc2 ON tc2.task_id = p2.task_id
           WHERE p2.status = 'WAITING_ASYNC'
             AND tc2.pending_async_job_ref IS NOT NULL
             AND (
               -- A reference to itself can never resolve: the sweep looks up the
               -- referenced task, finds it not terminal (it is the task doing the
               -- waiting) and skips it forever. Measured live on e1048e48, which had
               -- its own task id as its job reference.
               tc2.pending_async_job_ref IN (
                 p2.task_id::text,
                 'heal-l3-repair:' || p2.task_id::text
               )
               OR NOT EXISTS (
                 SELECT 1 FROM tasks c
                  WHERE c.task_id::text = tc2.pending_async_job_ref
                     OR 'heal-l3-repair:' || c.task_id::text = tc2.pending_async_job_ref
               )
               OR EXISTS (
                 SELECT 1 FROM tasks c
                  WHERE (c.task_id::text = tc2.pending_async_job_ref
                         OR 'heal-l3-repair:' || c.task_id::text = tc2.pending_async_job_ref)
                    AND c.status IN ('COMPLETED', 'FAILED_ESCALATED')
               )
             )
           LIMIT $1::int
        )
      RETURNING p.task_id, p.target_zone_id, p.assigned_agent_id
    ), queued AS (
      INSERT INTO event_queue (event_type, target_agent_id, priority, payload_json)
      SELECT 'TASK_DISPATCH', swept.assigned_agent_id, 95,
             jsonb_build_object(
               'taskId', swept.task_id,
               'targetZoneId', swept.target_zone_id,
               'fromAsyncParentWake', TRUE,
               'note', 'waiting job reached a terminal state or vanished'
             )
        FROM swept
      RETURNING 1
    )
    SELECT task_id FROM swept`,
    [limit],
  );

  return { woken: parents.rowCount ?? 0, released: parents.rowCount ?? 0 };
}
