/**
 * Repository for task, schedule and archive access used by the tool dispatcher.
 *
 * Statements are inline literals with positional placeholders; every value is
 * bound in the second argument to `query()`.
 */
import type { Pool } from 'pg';

export interface TaskInsertInput {
  readonly title: string;
  readonly targetZoneId: string;
  readonly assignedAgentId: string | null;
  readonly priority: number;
  readonly objectiveSpec: Record<string, unknown>;
  /** The task that asked for this one; NULL for owner-originated work. */
  readonly parentTaskId?: string | null;
}

export interface ScheduleInsertInput {
  readonly creatorAgentId: string;
  readonly targetAgentId: string;
  readonly zoneId: string;
  readonly triggerMode: string;
  readonly cronExpr: string | null;
  readonly baseIntervalSec: number | null;
  readonly wakeReason: string;
  readonly maxRuns: number | null;
  readonly perRunTokenBudget: number;
  readonly nextRunAt: Date;
}

export async function insertTask(pool: Pool, input: TaskInsertInput): Promise<string> {
  // `campaign_id` is inherited from the parent rather than passed in: a child
  // task is part of its parent's campaign by definition, and the campaign's
  // daily budget only binds if the child actually carries the id.
  const res = await pool.query(
    `INSERT INTO tasks (title, target_zone_id, assigned_agent_id, status, priority, objective_spec, parent_task_id, campaign_id)
     VALUES ($1, $2, $3, 'QUEUED', $4, $5::jsonb, $6, (SELECT campaign_id FROM tasks WHERE task_id = $6))
     RETURNING task_id`,
    [
      input.title,
      input.targetZoneId,
      input.assignedAgentId,
      input.priority,
      JSON.stringify(input.objectiveSpec),
      input.parentTaskId ?? null,
    ],
  );
  return String(res.rows[0]!['task_id']);
}

export async function insertSchedule(pool: Pool, input: ScheduleInsertInput): Promise<string> {
  const res = await pool.query(
    'INSERT INTO agent_schedules (schedule_kind, creator_agent_id, target_agent_id, zone_id, trigger_mode, cron_expr, base_interval_sec, wake_reason, max_runs, per_run_token_budget, next_run_at) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11) RETURNING schedule_id',
    [
      'AI_SELF_TIMER',
      input.creatorAgentId,
      input.targetAgentId,
      input.zoneId,
      input.triggerMode,
      input.cronExpr,
      input.baseIntervalSec,
      input.wakeReason,
      input.maxRuns,
      input.perRunTokenBudget,
      input.nextRunAt,
    ],
  );
  return String(res.rows[0]!['schedule_id']);
}

/**
 * How many AI-created timers are live for a zone.
 *
 * The 30m/5m/10 guardrails apply to timers an agent creates for itself; they
 * were only ever checked on the REST path, so a model could schedule a timer
 * every minute through the tool and bypass them entirely.
 */
export async function countActiveZoneTimers(pool: Pool, zoneId: string): Promise<number> {
  const res = await pool.query(
    "SELECT COUNT(*)::int AS count FROM agent_schedules WHERE zone_id = $1 AND enabled = TRUE AND schedule_kind = 'AI_SELF_TIMER'",
    [zoneId],
  );
  return Number(res.rows[0]?.['count'] ?? 0);
}

export async function disableSchedule(pool: Pool, scheduleId: string): Promise<boolean> {
  const res = await pool.query(
    'UPDATE agent_schedules SET enabled = FALSE WHERE schedule_id = $1 RETURNING schedule_id',
    [scheduleId],
  );
  return (res.rowCount ?? 0) > 0;
}

export async function listMySchedules(
  pool: Pool,
  agentId: string,
): Promise<Array<Record<string, unknown>>> {
  const res = await pool.query(
    'SELECT schedule_id, schedule_kind, target_agent_id, cron_expr, next_run_at, enabled FROM agent_schedules WHERE creator_agent_id = $1 OR target_agent_id = $1 ORDER BY next_run_at ASC LIMIT 20',
    [agentId],
  );
  return res.rows;
}

/**
 * Records a stored artifact against the task that produced it.
 *
 * `tasks.output_artifacts` was in the schema and never written, so a completed
 * task gave no way back to what it made. Deduplicated because a retry of the
 * same hop may save the same URI twice.
 */
export async function appendTaskArtifact(
  pool: Pool,
  taskId: string,
  artifactUri: string,
): Promise<void> {
  await pool.query(
    `UPDATE tasks
        SET output_artifacts = ARRAY(
          SELECT DISTINCT u FROM unnest(output_artifacts || ARRAY[$2]::text[]) AS u
        )
      WHERE task_id = $1`,
    [taskId, artifactUri],
  );
}

export async function archiveChildren(
  pool: Pool,
  parentId: string,
): Promise<Array<Record<string, unknown>>> {
  const res = await pool.query(
    'SELECT dossier_id, title, level_depth, dossier_type FROM archive_dossier_nodes WHERE parent_dossier_id = $1 ORDER BY created_at DESC LIMIT 30',
    [parentId],
  );
  return res.rows;
}

export async function archiveRoots(pool: Pool): Promise<Array<Record<string, unknown>>> {
  const res = await pool.query(
    'SELECT dossier_id, title, level_depth, dossier_type FROM archive_dossier_nodes WHERE parent_dossier_id IS NULL ORDER BY created_at DESC LIMIT 30',
  );
  return res.rows;
}

export async function taskSnapshot(pool: Pool, taskId: string): Promise<Record<string, unknown>> {
  const res = await pool.query(
    'SELECT task_id, status, tokens_consumed FROM tasks WHERE task_id = $1',
    [taskId],
  );
  return res.rows[0] ?? {};
}
