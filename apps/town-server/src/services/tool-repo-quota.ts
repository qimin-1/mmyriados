/**
 * Repository for quota top-up and human-assist suspension.
 *
 * Statements are inline literals with positional placeholders; every value is
 * bound in the second argument to `query()`.
 */
import type { Pool } from 'pg';

export async function topupZoneQuota(
  pool: Pool,
  zoneId: string,
  extraTokens: number,
): Promise<void> {
  await pool.query(
    'UPDATE quota_ledgers SET virtual_limit_tokens = virtual_limit_tokens + $2 WHERE scope_type = $3 AND scope_id = $1 AND ledger_date = CURRENT_DATE',
    [zoneId, extraTokens, 'ZONE'],
  );
}

export async function suspendedAgentIds(pool: Pool): Promise<string[]> {
  const res = await pool.query(
    "SELECT agent_id FROM agents WHERE lifecycle_state = 'SUSPENDED_QUOTA'",
  );
  return res.rows.map((row) => String(row['agent_id']));
}

export async function resumeAgent(pool: Pool, agentId: string): Promise<void> {
  await pool.query(
    "UPDATE agents SET lifecycle_state = 'DISPATCHED', wait_priority = 100 WHERE agent_id = $1",
    [agentId],
  );
}

export async function suspendTaskForHuman(
  pool: Pool,
  taskId: string,
  agentId: string,
  zoneId: string,
  reason: string,
): Promise<void> {
  await pool.query(
    "UPDATE tasks SET status = 'SUSPENDED_HUMAN_ASSIST', otp_grant_until = NOW() + INTERVAL '5 minutes' WHERE task_id = $1",
    [taskId],
  );
  await pool.query(
    "UPDATE agents SET lifecycle_state = 'SUSPENDED_HUMAN_ASSIST' WHERE agent_id = $1",
    [agentId],
  );
  await pool.query(
    "INSERT INTO approval_requests (task_id, zone_id, risk_category, action_summary, status) VALUES ($1, $2, $3, $4, 'PENDING')",
    [taskId, zoneId, 'HUMAN_SCREEN_ASSIST', reason],
  );
}

/**
 * Park the current task behind a long-running background job (§10.4
 * `register_async_job`).
 *
 * Why this exists: an execution step that starts a build, a爬虫 run or any other
 * multi-minute process must not hold its interaction slot while it waits. The
 * spec's answer is `WAITING_ASYNC`: the lease is released so other agents can
 * use the zone, the job handle is recorded so the resume path can find it, and
 * the agent sleeps at zero token cost until `ZONE_JOB_FINISHED` arrives and
 * bumps it back to `DISPATCHED` with `wait_priority = 100`.
 *
 * `pending_async_job_ref` is the join key between the tool call that started
 * the work and the callback that reports it finished; `updateTaskCheckpoint` is
 * deliberately not touched here because the checkpoint belongs to the step loop,
 * not to the job registration.
 */
export async function parkTaskOnAsyncJob(
  pool: Pool,
  taskId: string,
  agentId: string,
  jobRef: string,
): Promise<void> {
  await pool.query(
    "UPDATE tasks SET status = 'WAITING_ASYNC' WHERE task_id = $1",
    [taskId],
  );
  await pool.query(
    "UPDATE task_checkpoints SET pending_async_job_ref = $2, updated_at = NOW() WHERE task_id = $1",
    [taskId, jobRef],
  );
  await pool.query(
    "UPDATE agents SET lifecycle_state = 'WAITING_ASYNC' WHERE agent_id = $1",
    [agentId],
  );
}

/**
 * Read back the job handle recorded for a task, so a resume can tell which
 * background job it is waiting on (used by the `ZONE_JOB_FINISHED` handler and
 * by orphan recovery to avoid resuming the wrong task).
 */
export async function pendingAsyncJobRef(pool: Pool, taskId: string): Promise<string | null> {
  const res = await pool.query(
    'SELECT pending_async_job_ref FROM task_checkpoints WHERE task_id = $1',
    [taskId],
  );
  const value = res.rows[0]?.['pending_async_job_ref'];
  return value === null || value === undefined ? null : String(value);
}
