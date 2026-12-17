/**
 * Read-only statements for the tool dispatcher's "town context" tool.
 *
 * The statements are passed to `query()` as inline literals. Each one is a
 * constant with positional placeholders and its values are bound in the second
 * argument, so no input ever reaches the statement text.
 */
import type { Pool } from 'pg';

export interface TownContextSnapshot {
  readonly zones: Array<Record<string, unknown>>;
  readonly agents: Array<Record<string, unknown>>;
  readonly pendingApprovals: number;
  readonly tasksByStatus: Array<Record<string, unknown>>;
  readonly activeTasks: Array<Record<string, unknown>>;
  readonly quotaSuspensions: Array<Record<string, unknown>>;
  readonly enabledSchedules: number;
  readonly recentScheduleRuns: Array<Record<string, unknown>>;
}

async function rowsOf(
  pool: Pool,
  sql: string,
  values?: unknown[],
): Promise<Array<Record<string, unknown>>> {
  try {
    const res = await pool.query<Record<string, unknown>>(sql, values);
    return res?.rows ?? [];
  } catch {
    return [];
  }
}

export async function readTownContext(pool: Pool): Promise<TownContextSnapshot> {
  const [
    zones,
    agents,
    approvals,
    tasksByStatus,
    activeTasks,
    quotaSuspensions,
    scheduleTotals,
    recentScheduleRuns,
  ] = await Promise.all([
    rowsOf(
      pool,
      `SELECT z.zone_id, z.runtime_status, z.max_action_slots, z.max_inspection_slots,
              COALESCE(l.active, 0)::int AS active_action_leases,
              COALESCE(w.waiting, 0)::int AS waiting_agents
         FROM zones z
         LEFT JOIN (
           SELECT zone_id, COUNT(*)::int AS active
             FROM zone_leases
            WHERE released_at IS NULL AND expires_at > NOW() AND plane = 'ACTION'
            GROUP BY zone_id
         ) l ON l.zone_id = z.zone_id
         LEFT JOIN (
           SELECT waiting_for_zone_id, COUNT(*)::int AS waiting
             FROM agents
            WHERE archived_at IS NULL AND waiting_for_zone_id IS NOT NULL
            GROUP BY waiting_for_zone_id
         ) w ON w.waiting_for_zone_id = z.zone_id
        WHERE z.retired_at IS NULL
        ORDER BY z.zone_id LIMIT 40`,
    ),
    /*
     * Archived agents are not part of the town.
     *
     * Retirement is a soft delete (the row stays, `archived_at` is set), so a query
     * without this filter offered an agent a colleague that no longer exists. Measured
     * live: `worker-1__clone_a4964974` was archived at 10:35 and still assigned task
     * `2ee971ad` at 11:47, because the town snapshot said it was available.
     */
    rowsOf(
      pool,
      `SELECT agent_id, lifecycle_state, current_zone_id, active_task_id,
              waiting_for_zone_id, last_active_at
         FROM agents
        WHERE archived_at IS NULL
        ORDER BY agent_id LIMIT 40`,
    ),
    rowsOf(pool, "SELECT COUNT(*)::text AS cnt FROM approval_requests WHERE status = 'PENDING'"),
    rowsOf(pool, 'SELECT status, COUNT(*)::int AS count FROM tasks GROUP BY status ORDER BY count DESC'),
    rowsOf(
      pool,
      `SELECT task_id, title, status, assigned_agent_id, target_zone_id, created_at
         FROM tasks
        WHERE status NOT IN ('COMPLETED', 'FAILED_ESCALATED', 'CANCELLED')
        ORDER BY created_at DESC LIMIT 20`,
    ),
    /*
     * An agent can be parked in SUSPENDED_QUOTA while every zone still reports
     * ONLINE; surfacing the agent and the task that parked it is what lets a
     * supervisor tell "budget wait" from "zone down".
     */
    rowsOf(
      pool,
      `SELECT a.agent_id, a.active_task_id, t.status AS task_status, t.title AS task_title
         FROM agents a
         LEFT JOIN tasks t ON t.task_id = a.active_task_id
        WHERE a.lifecycle_state = 'SUSPENDED_QUOTA' AND a.archived_at IS NULL
        ORDER BY a.agent_id LIMIT 20`,
    ),
    rowsOf(
      pool,
      `SELECT COUNT(*)::int AS total,
              COUNT(*) FILTER (WHERE enabled)::int AS enabled
         FROM agent_schedules`,
    ),
    /*
     * Recent scheduled wakes: without these an auditor can set a 04:00 sweep but
     * has no way to tell whether it ran, failed or never fired.
     */
    rowsOf(
      pool,
      `SELECT schedule_id, planned_at, status, workflow_run_id, created_at
         FROM schedule_runs
        ORDER BY created_at DESC LIMIT 10`,
    ),
  ]);

  return {
    zones,
    agents,
    pendingApprovals: Number(approvals[0]?.['cnt'] ?? 0),
    tasksByStatus,
    activeTasks,
    quotaSuspensions,
    enabledSchedules: Number(scheduleTotals[0]?.['enabled'] ?? 0),
    recentScheduleRuns,
  };
}
