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
