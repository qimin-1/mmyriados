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
}

export async function readTownContext(pool: Pool): Promise<TownContextSnapshot> {
  const zones = await pool.query(
    'SELECT zone_id, runtime_status FROM zones ORDER BY zone_id LIMIT 40',
  );
  /*
   * Archived agents are not part of the town.
   *
   * Retirement is a soft delete (the row stays, `archived_at` is set), so a query
   * without this filter offered an agent a colleague that no longer exists. Measured
   * live: `worker-1__clone_a4964974` was archived at 10:35 and still assigned task
   * `2ee971ad` at 11:47, because the town snapshot said it was available.
   */
  const agents = await pool.query(
    `SELECT agent_id, lifecycle_state FROM agents
      WHERE archived_at IS NULL
      ORDER BY agent_id LIMIT 40`,
  );
  const approvals = await pool.query(
    "SELECT COUNT(*)::text AS cnt FROM approval_requests WHERE status = 'PENDING'",
  );
  return {
    zones: zones.rows,
    agents: agents.rows,
    pendingApprovals: Number(approvals.rows[0]?.['cnt'] ?? 0),
  };
}
