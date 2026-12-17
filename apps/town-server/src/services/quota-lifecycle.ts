/**
 * Two quota duties the spec gives the clock and the orange light.
 *
 * Spec 5.3: a quota-suspended task resumes when the owner's day rolls over, because
 * the daily allowance is per owner-local day. Nothing implemented that, so a task
 * parked at 23:00 stayed parked until the owner noticed.
 *
 * Spec 8.3 #2: when a task hits ORANGE_SOFT_STOP a supervisor is asked to inspect and
 * decide whether to release reserve budget. The threshold event was published to the
 * console and nothing else happened, so the answer was always whatever the executor
 * decided on its own.
 *
 * Both live here rather than in the ticker so the ticker stays a scheduler and this
 * stays the policy.
 */
import type { Pool } from 'pg';
import { getZonedDateParts } from '@ai-town/kernel-core';

export interface QuotaLifecycleDeps {
  readonly pool: Pool;
  readonly wsHub: {
    publishAlert(kind: string, frame: Record<string, unknown>): void;
    publishVisual(kind: string, frame: Record<string, unknown>): void;
  };
  /** Enqueues a task for an agent; the caller owns the queue shape. */
  readonly enqueueDispatch: (input: {
    readonly taskId: string;
    readonly agentId: string;
    readonly reason: string;
  }) => Promise<unknown>;
}

export interface QuotaLifecycleResult {
  readonly resumedAtDayRoll: number;
  readonly supervisorsNotified: number;
}

/**
 * Frees agents left in `SUSPENDED_QUOTA` without a suspended task behind them.
 *
 * The resume path used to walk only `tasks WHERE status = 'SUSPENDED_QUOTA'`, so an
 * agent whose parked task had been deleted, cancelled or otherwise gone stayed
 * parked forever — measured live: `mayor` was still `SUSPENDED_QUOTA` with a fresh
 * daily reserve pool and an `active_task_id` naming a row that no longer existed,
 * while the day marker had already advanced. The agent is the thing that blocks
 * dispatch; the task is only what put it there.
 *
 * Only agents with no suspended task of their own (by assignment or by active id)
 * are released, so a legitimate park is never undone. Takes no day marker so it can
 * run on every tick, including after a manual quota reset.
 */
export async function releaseStaleQuotaSuspendedAgents(pool: Pool): Promise<number> {
  const released = await pool.query<{ agent_id: string }>(
    `UPDATE agents a
        SET lifecycle_state = 'IDLE',
            active_task_id = NULL,
            waiting_for_zone_id = NULL,
            queued_since = NULL,
            current_zone_id = COALESCE(a.home_zone_id, a.current_zone_id)
      WHERE a.lifecycle_state = 'SUSPENDED_QUOTA'
        AND NOT EXISTS (
          SELECT 1 FROM tasks t
           WHERE t.status = 'SUSPENDED_QUOTA'
             AND (t.assigned_agent_id = a.agent_id OR t.task_id = a.active_task_id)
        )
      RETURNING a.agent_id`,
  );
  return released.rowCount ?? 0;
}

/**
 * Resumes every quota-suspended task when the owner-local day changes.
 *
 * The day boundary is computed from the owner timezone rather than UTC: the allowance
 * is per owner-local day, and a UTC-based reset would hand back budget at 08:00 local
 * for a Shanghai owner.
 *
 * Idempotent within a day: the marker row records the last day that was rolled, so the
 * per-minute tick does not re-dispatch on every pass.
 */
export async function resumeQuotaOnDayRoll(
  pool: Pool,
  ownerTimezone: string,
  enqueueDispatch: QuotaLifecycleDeps['enqueueDispatch'],
  now: Date = new Date(),
): Promise<number> {
  const parts = getZonedDateParts(now, ownerTimezone);
  const today = `${String(parts.year)}-${String(parts.month).padStart(2, '0')}-${String(parts.day).padStart(2, '0')}`;

  // Heal orphaned agent parks before the day marker check: being stuck must not wait
  // for tomorrow just because the marker for today was already written.
  await releaseStaleQuotaSuspendedAgents(pool);

  /*
   * The marker is a config row rather than an in-memory field so a restart does not
   * repeat the resume, and so two instances cannot both do it.
   */
  const marker = await pool.query<{ config_value_json: unknown }>(
    `SELECT config_value_json FROM system_configs WHERE config_key = 'quota.last_resumed_day'`,
  );
  const lastDay =
    typeof marker.rows[0]?.config_value_json === 'string' ? marker.rows[0].config_value_json : '';
  if (lastDay === today) return 0;

  const suspended = await pool.query<{ task_id: string; assigned_agent_id: string | null }>(
    `SELECT task_id, assigned_agent_id FROM tasks WHERE status = 'SUSPENDED_QUOTA' ORDER BY created_at ASC`,
  );
  if ((suspended.rowCount ?? 0) === 0) {
    await writeMarker(pool, today);
    return 0;
  }

  let resumed = 0;
  for (const row of suspended.rows) {
    await pool.query(
      `UPDATE tasks SET status = 'QUEUED', priority = GREATEST(priority, 100) WHERE task_id = $1`,
      [row.task_id],
    );
    if (row.assigned_agent_id) {
      await pool.query(
        `UPDATE agents
            SET lifecycle_state = 'DISPATCHED', waiting_for_zone_id = NULL, queued_since = NULL
          WHERE agent_id = $1 AND lifecycle_state = 'SUSPENDED_QUOTA'`,
        [row.assigned_agent_id],
      );
      await enqueueDispatch({
        taskId: row.task_id,
        agentId: row.assigned_agent_id,
        reason: `quota day rollover ${today}`,
      });
    }
    resumed += 1;
  }

  await writeMarker(pool, today);
  return resumed;
}

/** Writes the day marker as a config row. */
async function writeMarker(pool: Pool, day: string): Promise<void> {
  await pool.query(
    `INSERT INTO system_configs (config_key, config_value_json, updated_by, updated_at)
     VALUES ('quota.last_resumed_day', to_jsonb($1::text), 'quota-lifecycle', NOW())
     ON CONFLICT (config_key) DO UPDATE
       SET config_value_json = to_jsonb($1::text),
           config_version = system_configs.config_version + 1,
           updated_at = NOW()`,
    [day],
  );
}

/**
 * Asks a supervisor to inspect a task that hit the orange soft stop.
 *
 * The work is a normal review-shaped task assigned to the task's reviewer, falling
 * back to the mayor: a supervisor decision has to come from someone with INSPECTION
 * rights on the zone, and that is what the reviewer field already names.
 *
 * The instruction carries the evidence the supervisor needs — ledger ratio, the two
 * grants the task may still spend — so the decision does not require a round trip.
 */
/**
 * The municipal zone a quota inspection runs in.
 *
 * An inspection is a *decision*, not work in the zone that ran out of budget.
 * Creating it against the suspended external zone meant the executor demanded an
 * ACTION lease there and the gateway refused MAYOR outright (403), and that zone's
 * ledger was at 100% besides — so the inspection tripped the very soft stop it was
 * supposed to resolve, producing `配额验货：配额验货：…` without end.
 *
 * The citadel is INTERNAL: its tools run in-process, it needs no lease, and the
 * mayor holds the review rights the task requires.
 */
const QUOTA_INSPECTION_ZONE = 'zone.citadel';

export async function requestSoftStopInspection(
  deps: QuotaLifecycleDeps,
  input: {
    readonly taskId: string;
    readonly zoneId: string;
    readonly ratio: number;
  },
): Promise<{ notified: boolean; reviewerId: string | null }> {
  /*
   * Idempotency: the soft stop fires on every hop that crosses the ratio, so
   * without this guard one parked task produced an inspection per attempt and the
   * titles nested (`配额验货：配额验货：…`).
   */
  const existing = await deps.pool.query(
    `SELECT 1 FROM tasks
      WHERE status NOT IN ('COMPLETED', 'FAILED_ESCALATED')
        AND objective_spec->>'kind' = 'QUOTA_SOFT_STOP_INSPECTION'
        AND objective_spec->>'suspendedTaskId' = $1
      LIMIT 1`,
    [input.taskId],
  );
  if ((existing.rowCount ?? 0) > 0) {
    return { notified: false, reviewerId: null };
  }

  const task = await deps.pool.query<{
    reviewer_agent_id: string | null;
    title: string;
    reserve_grants_used: number;
  }>(
    `SELECT reviewer_agent_id, title, reserve_grants_used FROM tasks WHERE task_id = $1`,
    [input.taskId],
  );
  const reviewerId = task.rows[0]?.reviewer_agent_id ?? 'mayor';
  const title = task.rows[0]?.title ?? input.taskId;
  // Read from the row, not passed in: the counter is the schema's, and a caller
  // guessing at it is how a supervisor ends up promising a grant that cannot happen.
  const grantsExhausted = Number(task.rows[0]?.reserve_grants_used ?? 0) >= 2;

  const created = await deps.pool.query<{ task_id: string }>(
    `INSERT INTO tasks (parent_task_id, target_zone_id, assigned_agent_id, reviewer_agent_id,
                        title, objective_spec, priority, status, virtual_token_limit)
     VALUES ($1, $2, $3, 'mayor', $4, $5::jsonb, 90, 'QUEUED', 60000)
     RETURNING task_id`,
    [
      input.taskId,
      // Municipal home: no lease, no RBAC friction, no second soft stop.
      QUOTA_INSPECTION_ZONE,
      reviewerId,
      `配额验货：${title}`.slice(0, 250),
      JSON.stringify({
        kind: 'QUOTA_SOFT_STOP_INSPECTION',
        parentTaskId: input.taskId,
        // Named so the supervisor can pass them straight to grant_reserve_quota:
        // the grant must target the parked task, never this inspection.
        suspendedTaskId: input.taskId,
        suspendedZoneId: input.zoneId,
        ledgerRatio: input.ratio,
        grantsExhausted,
        instruction:
          '这个任务触发了 Orange 软停。请检查它的真实进展与剩余预算，决定是否动用保留池。'
          + '若要放行，调用 grant_reserve_quota：targetTaskId 设为 suspendedTaskId（'
          + input.taskId + '），scopeId 设为 ' + input.zoneId + '；单任务上限 2 次。'
          + '若不放行，让它停在原处等主人时区零点复工。',
      }),
    ],
  );

  const inspectionId = created.rows[0]?.task_id;
  if (!inspectionId) return { notified: false, reviewerId: null };

  await deps.enqueueDispatch({
    taskId: inspectionId,
    agentId: reviewerId,
    reason: 'quota soft-stop inspection',
  });
  deps.wsHub.publishAlert('QUOTA_INSPECTION_REQUESTED', {
    taskId: input.taskId,
    inspectionTaskId: inspectionId,
    reviewerId,
    ratio: input.ratio,
  });

  return { notified: true, reviewerId };
}
