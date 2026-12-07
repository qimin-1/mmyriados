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
  const agents = await pool.query(
    'SELECT agent_id, lifecycle_state FROM agents ORDER BY agent_id LIMIT 40',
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
