/**
 * Repository for quota top-up and human-assist suspension.
 *
 * Statements are inline literals with positional placeholders; every value is
 * bound in the second argument to `query()`.
 */
import type { Pool } from 'pg';

/**
 * Draws tokens out of the mayor's reserve pool for one owner-timezone day.
 *
 * `grantReserveQuota` used to raise the zone's ceiling and never debit anything,
 * so the pool had a size on paper and no floor: a manager could grant every
 * zone an unlimited top-up as long as its two grants lasted. The conditional
 * update is the floor — it only matches while the draw fits inside the pool.
 */
export async function debitReservePool(
  pool: Pool,
  tokens: number,
  ledgerDate: string,
): Promise<{ ok: true; remaining: number } | { ok: false; reason: string; remaining: number }> {
  const debited = await pool.query<{ remaining: string | number }>(
    `UPDATE quota_ledgers
        SET consumed_tokens = consumed_tokens + $2,
            updated_at = NOW()
      WHERE ledger_date = $1::date
        AND scope_type = 'MAYOR_RESERVE_POOL'
        AND scope_id = 'MAYOR_RESERVE_POOL'
        AND consumed_tokens + $2 <= virtual_limit_tokens + manual_topup_tokens
      RETURNING (virtual_limit_tokens + manual_topup_tokens) - consumed_tokens AS remaining`,
    [ledgerDate, tokens],
  );
  if ((debited.rowCount ?? 0) > 0) {
    return { ok: true, remaining: Number(debited.rows[0]?.remaining ?? 0) };
  }

  // Nothing was drawn: either the pool is not seeded for today or the draw does
  // not fit. The caller needs to know which, so read the row back.
  const current = await pool.query<{ remaining: string | number | null }>(
    `SELECT (virtual_limit_tokens + manual_topup_tokens) - consumed_tokens AS remaining
       FROM quota_ledgers
      WHERE ledger_date = $1::date
        AND scope_type = 'MAYOR_RESERVE_POOL'
        AND scope_id = 'MAYOR_RESERVE_POOL'`,
    [ledgerDate],
  );
  if (!current.rows[0]) {
    return { ok: false, reason: 'reserve pool is not funded for today', remaining: 0 };
  }
  return {
    ok: false,
    reason: 'draw exceeds the reserve pool',
    remaining: Number(current.rows[0].remaining ?? 0),
  };
}

/**
 * Adds tokens to a zone's ledger for one owner-timezone day.
 *
 * `ledgerDate` is passed in rather than taken from `CURRENT_DATE`: the spec
 * makes the day boundary the owner's, and between 00:00 and 08:00 in Shanghai
 * the server's UTC date is still yesterday. The old statement also only ran an
 * UPDATE, so on a fresh day it matched zero rows and silently granted nothing
 * while still reporting success.
 */
export async function topupZoneQuota(
  pool: Pool,
  zoneId: string,
  extraTokens: number,
  ledgerDate: string,
): Promise<void> {
  await pool.query(
    `INSERT INTO quota_ledgers
       (ledger_date, scope_type, scope_id, virtual_limit_tokens, manual_topup_tokens)
     VALUES ($3::date, 'ZONE', $1, $2, $2)
     ON CONFLICT (ledger_date, scope_type, scope_id) DO UPDATE
     SET virtual_limit_tokens = quota_ledgers.virtual_limit_tokens + EXCLUDED.virtual_limit_tokens,
         manual_topup_tokens = quota_ledgers.manual_topup_tokens + EXCLUDED.manual_topup_tokens,
         updated_at = NOW()`,
    [zoneId, extraTokens, ledgerDate],
  );
}

/**
 * Claims one of a task's two reserve grants.
 *
 * Returns false when both are already spent. `tasks.reserve_grants_used` existed
 * with no reader, so the "max 2 per task" ceiling was advisory only.
 */
export async function claimReserveGrant(pool: Pool, taskId: string): Promise<boolean> {
  const res = await pool.query(
    'UPDATE tasks SET reserve_grants_used = reserve_grants_used + 1 WHERE task_id = $1 AND reserve_grants_used < 2',
    [taskId],
  );
  return (res.rowCount ?? 0) > 0;
}

export async function suspendedAgentIds(pool: Pool): Promise<string[]> {
  const res = await pool.query(
    "SELECT agent_id FROM agents WHERE lifecycle_state = 'SUSPENDED_QUOTA'",
  );
  return res.rows.map((row) => String(row['agent_id']));
}

/**
 * Raises one task's own budget and wakes it, returning what the row now allows.
 *
 * A grant used to top up the *zone* ledger only. A task parked because it had
 * spent its own `virtual_token_limit` was therefore still over its personal
 * ceiling after the grant: the budget it was judged against had not moved, so it
 * went straight back to SUSPENDED_QUOTA on the next dispatch. Spec §5.3 gives the
 * reserve grant to the task, which is why the limit it compares against is the
 * task's.
 *
 * Returns null when the task does not exist or is already closed, so the caller
 * can report the refusal instead of claiming a grant that changed nothing.
 */
export async function raiseTaskBudget(
  pool: Pool,
  taskId: string,
  extraTokens: number,
): Promise<{ virtualTokenLimit: number; tokensConsumed: number; status: string } | null> {
  const res = await pool.query<{
    virtual_token_limit: string | number;
    tokens_consumed: string | number;
    status: string;
  }>(
    `UPDATE tasks
        SET virtual_token_limit = virtual_token_limit + $2
      WHERE task_id = $1
        AND status NOT IN ('COMPLETED', 'FAILED_ESCALATED')
      RETURNING virtual_token_limit, tokens_consumed, status`,
    [taskId, extraTokens],
  );
  const row = res.rows[0];
  if (!row) return null;
  return {
    virtualTokenLimit: Number(row.virtual_token_limit),
    tokensConsumed: Number(row.tokens_consumed),
    status: row.status,
  };
}

export async function resumeAgent(pool: Pool, agentId: string): Promise<void> {
  await pool.query(
    "UPDATE agents SET lifecycle_state = 'DISPATCHED', wait_priority = 100 WHERE agent_id = $1",
    [agentId],
  );
}

/**
 * Parks a task until a person takes over the screen.
 *
 * The approval row is deliberately not written here. `notifyHumanAssist` owns
 * it, because that same port is what pushes the request to the phones. The copy
 * that used to live here both duplicated every request and omitted the NOT NULL
 * `agent_id` / `frozen_call_args` columns, so it could never have inserted.
 */
export async function suspendTaskForHuman(
  pool: Pool,
  taskId: string,
  agentId: string,
): Promise<void> {
  await pool.query(
    "UPDATE tasks SET status = 'SUSPENDED_HUMAN_ASSIST', otp_grant_until = NOW() + INTERVAL '5 minutes' WHERE task_id = $1",
    [taskId],
  );
  await pool.query(
    "UPDATE agents SET lifecycle_state = 'SUSPENDED_HUMAN_ASSIST' WHERE agent_id = $1",
    [agentId],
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
