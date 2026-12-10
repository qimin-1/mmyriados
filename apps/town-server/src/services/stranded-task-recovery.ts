/**
 * Brings tasks that no live process owns back into the queue at startup.
 *
 * A task is stranded when its status says work is happening but nothing is
 * happening: a crash mid-run leaves RUNNING with no lease, a restart leaves
 * QUEUED with no pending event, and a failed review leaves REJECTED_REWORK with
 * nobody re-dispatching it. All three sit forever, because no code path looks at
 * them again — measured on the live database: RUNNING 1, QUEUED 3,
 * REJECTED_REWORK 7, with event_queue's pending count at zero.
 *
 * The four passes below are ordered from most-specific to least, and each one
 * only acts on a row that no PENDING event already covers, so running this on
 * every boot is idempotent: a healthy town recovers nothing.
 */
import type { Pool } from 'pg';

export interface RecoveryQueue {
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

export interface StrandedTaskRecovery {
  /** RUNNING tasks whose lease expired and whose agent is no longer stepping. */
  readonly running: number;
  /** QUEUED tasks with no pending dispatch event. */
  readonly queued: number;
  /** REJECTED_REWORK tasks nobody is re-running. */
  readonly rework: number;
  /** Agents put back into DISPATCHED so the dispatcher can hand them work. */
  readonly agentsRequeued: number;
  /** QUEUED tasks with no worker that can never run; closed instead of retried. */
  readonly abandoned: number;
}

/** Rows scanned per pass; a bigger backlog is picked up on the next boot tick. */
const BATCH = 200;

/**
 * Re-enqueues a dispatch for every stranded task.
 *
 * The payload carries the task id and the target zone only. Anything the
 * provider needs beyond that (the checkpoint, the objective) the executor reads
 * from the database itself, which keeps this from guessing at a schema it does
 * not own.
 */
export async function recoverStrandedTasks(
  pool: Pool,
  queue: RecoveryQueue,
): Promise<StrandedTaskRecovery> {
  // Pass 0: a lease that expired while its owner still thinks it holds the slot.
  // Releasing first is what lets pass 1 recognise the agent as free.
  await pool.query(
    `UPDATE zone_leases
        SET released_at = NOW()
      WHERE released_at IS NULL AND expires_at <= NOW()`,
  );

  /*
   * Pass 1 — RUNNING with nothing running behind it.
   *
   * "Nothing" means: no unexpired lease for the assigned agent on the target
   * zone, and no PENDING/PROCESSING event carrying this task id. An agent still
   * genuinely executing holds a lease, so it is skipped.
   */
  const running = await pool.query<{ task_id: string; assigned_agent_id: string; target_zone_id: string }>(
    `SELECT t.task_id, t.assigned_agent_id, t.target_zone_id
       FROM tasks t
      WHERE t.status = 'RUNNING'
        AND NOT EXISTS (
          SELECT 1 FROM zone_leases zl
           WHERE zl.agent_id = t.assigned_agent_id
             AND zl.zone_id = t.target_zone_id
             AND zl.plane = 'ACTION'
             AND zl.released_at IS NULL
             AND zl.expires_at > NOW()
        )
        AND NOT EXISTS (
          SELECT 1 FROM event_queue eq
           WHERE eq.status IN ('PENDING', 'PROCESSING')
             AND (eq.payload_json->>'taskId' = t.task_id::text OR eq.coalesce_key = t.task_id::text)
        )
      ORDER BY t.created_at ASC
      LIMIT ${BATCH}`,
  );

  let agentsRequeued = 0;
  for (const row of running.rows) {
    // The task goes back to QUEUED before the event is enqueued: the executor
    // only accepts QUEUED/DISPATCHED, so enqueueing first would race a worker
    // that reads RUNNING and skips.
    await pool.query(`UPDATE tasks SET status = 'QUEUED' WHERE task_id = $1`, [row.task_id]);
    // A stale active_task_id is what keeps the agent out of the roster's free
    // pool; clearing it is part of releasing, not a separate concern.
    const agent = await pool.query<{ lifecycle_state: string }>(
      `UPDATE agents
          SET lifecycle_state = 'DISPATCHED',
              active_task_id = $1,
              waiting_for_zone_id = NULL,
              queued_since = NULL
        WHERE agent_id = $2
          AND lifecycle_state IN ('ACTIVE_STEP', 'WAITING_ASYNC', 'DISPATCHED', 'IDLE')
        RETURNING lifecycle_state`,
      [row.task_id, row.assigned_agent_id],
    );
    if ((agent.rowCount ?? 0) > 0) agentsRequeued += 1;

    await queue.enqueueEvent(pool, {
      eventType: 'TASK_DISPATCH',
      targetAgentId: row.assigned_agent_id,
      coalesceKey: `recover:${row.task_id}`,
      priority: 100,
      payload: {
        taskId: row.task_id,
        targetZoneId: row.target_zone_id,
        orphanRecovery: true,
      },
    });
  }

  /*
   * Pass 2 — QUEUED with no dispatch event behind it.
   *
   * This is the crash-window case: the status was written, the process died
   * before the event landed. No agent state is touched here; dispatch is what
   * assigns one.
   */
  const queued = await pool.query<{ task_id: string; assigned_agent_id: string | null; target_zone_id: string }>(
    `SELECT t.task_id, t.assigned_agent_id, t.target_zone_id
       FROM tasks t
      WHERE t.status = 'QUEUED'
        AND t.assigned_agent_id IS NOT NULL
        /* Parked-on-purpose tasks are waiting for a condition, not for an event. */
        AND t.objective_spec->>'parkedReason' IS NULL
        AND NOT EXISTS (
          SELECT 1 FROM event_queue eq
           WHERE eq.status IN ('PENDING', 'PROCESSING')
             AND (eq.payload_json->>'taskId' = t.task_id::text OR eq.coalesce_key = t.task_id::text)
        )
      ORDER BY t.priority DESC, t.created_at ASC
      LIMIT ${BATCH}`,
  );

  for (const row of queued.rows) {
    await queue.enqueueEvent(pool, {
      eventType: 'TASK_DISPATCH',
      ...(row.assigned_agent_id ? { targetAgentId: row.assigned_agent_id } : {}),
      coalesceKey: `recover:${row.task_id}`,
      priority: 80,
      payload: {
        taskId: row.task_id,
        targetZoneId: row.target_zone_id,
        orphanRecovery: true,
      },
    });
  }

  /*
   * Pass 2b — QUEUED with no worker at all.
   *
   * `runTask` reports "task has no assigned agent" and returns, so re-dispatching
   * one of these changes nothing except the retry counter. They accumulated from
   * the L3 heal loop, which inserted its repairs without a worker; the terminal
   * state that loop would eventually have reached is FAILED_ESCALATED, so it is
   * written here rather than replayed through four rounds of healing.
   */
  const abandoned = await pool.query<{ task_id: string }>(
    `UPDATE tasks
        SET status = 'FAILED_ESCALATED',
            objective_spec = COALESCE(objective_spec, '{}'::jsonb)
              || jsonb_build_object(
                   'isolatedReason', 'NO_ASSIGNED_AGENT',
                   'isolatedAt', NOW()::text
                 )
      WHERE status = 'QUEUED'
        AND assigned_agent_id IS NULL
      RETURNING task_id`,
  );

  /*
   * Pass 3 — REJECTED_REWORK waiting for a re-run nobody scheduled.
   *
   * Rework is dispatched at a higher priority than first dispatch: it already
   * holds a checkpoint and has blocked a reviewer once.
   */
  const rework = await pool.query<{ task_id: string; assigned_agent_id: string | null; target_zone_id: string }>(
    `SELECT t.task_id, t.assigned_agent_id, t.target_zone_id
       FROM tasks t
      WHERE t.status = 'REJECTED_REWORK'
        AND NOT EXISTS (
          SELECT 1 FROM event_queue eq
           WHERE eq.status IN ('PENDING', 'PROCESSING')
             AND (eq.payload_json->>'taskId' = t.task_id::text OR eq.coalesce_key = t.task_id::text)
        )
      ORDER BY t.rework_count ASC, t.created_at ASC
      LIMIT ${BATCH}`,
  );

  for (const row of rework.rows) {
    await pool.query(`UPDATE tasks SET status = 'QUEUED' WHERE task_id = $1`, [row.task_id]);
    await queue.enqueueEvent(pool, {
      eventType: 'TASK_DISPATCH',
      ...(row.assigned_agent_id ? { targetAgentId: row.assigned_agent_id } : {}),
      coalesceKey: `recover:${row.task_id}`,
      priority: 100,
      payload: {
        taskId: row.task_id,
        targetZoneId: row.target_zone_id,
        orphanRecovery: true,
        rework: true,
      },
    });
  }

  return {
    running: running.rowCount ?? 0,
    queued: queued.rowCount ?? 0,
    rework: rework.rowCount ?? 0,
    agentsRequeued,
    abandoned: abandoned.rowCount ?? 0,
  };
}
