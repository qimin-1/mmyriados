/**
 * Recovers tasks left `RUNNING` by a dispatch that declined to run them.
 *
 * The leak this closes is subtle and was measured live: a restart interrupts a
 * running task, leaving `tasks.status = 'RUNNING'` while the event that was
 * carrying it sits in `PROCESSING`. The stale-event sweep puts that event back in
 * the queue, the dispatcher delivers it again — and `runTask` sees `RUNNING`,
 * takes its idempotency guard, and *returns without doing anything*. The drain
 * then marks the event DONE, so from that moment nothing in the system references
 * the task again. It is not waiting on a slow model; it is waiting on nothing.
 *
 * Measured on the live database: two tasks in that state for eight hours, zero
 * tokens, one worker already IDLE and one parked in DISPATCHED.
 *
 * Boot-time recovery cannot catch this because it runs once, and at that moment
 * the event is still PENDING — its "is a dispatch already covering this?" test
 * says yes, correctly, and skips. The condition only appears *after* the retry
 * is consumed. So the check belongs on the clock, not at boot.
 *
 * The safety window is the whole point: a task that is genuinely mid-hop has an
 * unexpired lease (renewed every 15s) and a checkpoint written every step, so
 * requiring *both* to be stale keeps a slow model's 180s hop alive. On top of
 * that, this process knows its own in-flight work exactly — `activeAbortControllers`
 * — and anything in there is never touched.
 */
import type { Pool } from 'pg';

/**
 * The queue surface this sweep needs.
 *
 * Deliberately identical to `ModelParkQueue`: the ticker assembly already holds
 * that object and passes it through, so no cast is needed and the compiler keeps
 * checking the call. A `coalesceKey` is not used because the status moves to
 * QUEUED before the enqueue — a second sweep therefore cannot see the same row
 * again, which is what the key would have been deduplicating.
 */
export interface RunningSweepQueue {
  enqueueEvent(
    pool: Pool,
    input: {
      eventType: string;
      targetAgentId?: string;
      priority?: number;
      payload: Record<string, unknown>;
    },
  ): Promise<{ eventId: string | number }>;
}

export interface RunningSweepResult {
  /** Tasks put back in QUEUED and re-dispatched. */
  readonly requeued: number;
  /** Tasks whose worker vanished; set back to QUEUED with the agent freed. */
  readonly orphansReleased: number;
  /** Agents moved from a stale ACTIVE_STEP back to DISPATCHED. */
  readonly agentsFreed: number;
}

/**
 * A task RUNNING with no activity for this long is not being worked on.
 *
 * Chosen well above the worst measured hop: a reasoning model on the live pool
 * answered a one-line question in 16s and the configured per-call ceiling is
 * 180s, so ten minutes of complete silence — no lease renewal, no checkpoint —
 * cannot be a slow model still thinking. Two independent signals must both be
 * stale, so one of them alone never trips this.
 */
export const RUNNING_SILENT_SECONDS = 600;

/** Rows handled per sweep; a bigger backlog is picked up on the next tick. */
const BATCH = 50;

export async function sweepSilentRunningTasks(
  pool: Pool,
  queue: RunningSweepQueue,
  options: {
    /** Agents this process is actually executing right now. Never touched. */
    liveAgentIds?: ReadonlySet<string>;
    silentSeconds?: number;
  } = {},
): Promise<RunningSweepResult> {
  const silentSeconds = options.silentSeconds ?? RUNNING_SILENT_SECONDS;
  const live = options.liveAgentIds ?? new Set<string>();

  /*
   * The candidate query joins three independent liveness signals rather than
   * trusting the status column:
   *
   *   * an unexpired ACTION lease means the executor is renewing it — alive;
   *   * a checkpoint updated inside the window means a step completed — alive;
   *   * a PENDING/PROCESSING event with this task id means a dispatch is queued
   *     or running — alive.
   *
   * Only a row with none of the three is silent. The agent's own state is
   * deliberately NOT part of the test: a crashed run leaves the agent in
   * ACTIVE_STEP forever, which is precisely one of the states this must catch.
   */
  const candidates = await pool.query<{
    task_id: string;
    assigned_agent_id: string | null;
    target_zone_id: string;
  }>(
    `SELECT t.task_id, t.assigned_agent_id, t.target_zone_id
       FROM tasks t
      WHERE t.status = 'RUNNING'
        AND NOT EXISTS (
          SELECT 1 FROM zone_leases zl
           WHERE zl.task_id = t.task_id
             AND zl.plane = 'ACTION'
             AND zl.released_at IS NULL
             AND zl.expires_at > NOW()
        )
        AND NOT EXISTS (
          SELECT 1 FROM task_checkpoints tc
           WHERE tc.task_id = t.task_id
             AND tc.updated_at > NOW() - ($1 * INTERVAL '1 second')
        )
        AND NOT EXISTS (
          SELECT 1 FROM event_queue eq
           WHERE eq.status IN ('PENDING', 'PROCESSING')
             AND (eq.payload_json->>'taskId' = t.task_id::text
                  OR eq.coalesce_key = t.task_id::text)
        )
      ORDER BY t.created_at ASC
      LIMIT $2`,
    [silentSeconds, BATCH],
  );

  let requeued = 0;
  let orphansReleased = 0;
  let agentsFreed = 0;
  for (const row of candidates.rows) {
    const agentId = row.assigned_agent_id;
    // This process holds a live run for the agent: whatever the database says,
    // the loop is in memory and must finish on its own terms.
    if (agentId && live.has(agentId)) continue;

    // A worker that has been archived or removed cannot be re-dispatched to.
    // Closing the task is the only honest outcome; leaving it RUNNING is the
    // leak this sweep exists to end.
    if (!agentId) {
      const closed = await pool.query(
        `UPDATE tasks
            SET status = 'FAILED_ESCALATED',
                objective_spec = COALESCE(objective_spec, '{}'::jsonb)
                  || jsonb_build_object(
                       'isolatedReason', 'RUNNING_WITH_NO_AGENT',
                       'isolatedAt', NOW()::text
                     )
          WHERE task_id = $1 AND status = 'RUNNING'
          RETURNING task_id`,
        [row.task_id],
      );
      if ((closed.rowCount ?? 0) > 0) orphansReleased += 1;
      continue;
    }

    /*
     * Order matters and mirrors the boot-time recovery: the status has to move
     * to QUEUED *before* the event is enqueued. `runTask` only accepts QUEUED
     * and DISPATCHED, so an event delivered to a task still marked RUNNING would
     * hit the same idempotency guard and be marked done again — the exact loop
     * this is fixing.
     */
    const moved = await pool.query(
      `UPDATE tasks SET status = 'QUEUED'
        WHERE task_id = $1 AND status = 'RUNNING'
        RETURNING task_id`,
      [row.task_id],
    );
    // Lost a race with a real dispatch or the executor itself: leave it alone.
    if ((moved.rowCount ?? 0) === 0) continue;

    // Free the worker so the roster can hand it the re-dispatched task. A
    // stale `active_task_id` is what keeps an agent out of the free pool.
    const agent = await pool.query(
      `UPDATE agents
          SET lifecycle_state = 'DISPATCHED',
              active_task_id = NULL,
              waiting_for_zone_id = NULL,
              queued_since = NULL
        WHERE agent_id = $1
          AND active_task_id = $2
          AND lifecycle_state IN ('ACTIVE_STEP', 'DISPATCHED', 'WAITING_ASYNC')
        RETURNING agent_id`,
      [agentId, row.task_id],
    );
    if ((agent.rowCount ?? 0) > 0) agentsFreed += 1;

    await queue.enqueueEvent(pool, {
      eventType: 'TASK_DISPATCH',
      targetAgentId: agentId,
      priority: 90,
      payload: {
        taskId: row.task_id,
        targetZoneId: row.target_zone_id,
        recoveredFromSilentRunning: true,
      },
    });
    requeued += 1;
  }

  return { requeued, orphansReleased, agentsFreed };
}
