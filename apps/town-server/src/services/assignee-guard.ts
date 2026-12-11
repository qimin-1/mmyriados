/**
 * Confirms an assignee can take work.
 *
 * Retirement is a soft delete: `RETIRE` sets `archived_at` and keeps the row. Every
 * place that offers or accepts an agent id therefore has to exclude archived ones, and
 * three places did not — `peek_town_context` listed them, `dispatch_task` accepted
 * them, and the spawn ceiling counted them. Measured live: `worker-1__clone_a4964974`
 * was archived at 10:35 and still assigned task `2ee971ad` at 11:47.
 *
 * Lives in its own module because the dispatcher sits at the 800-line rail and this is
 * the kind of check other call sites will want too.
 */
import type { Pool } from 'pg';

export type AssigneeCheck = { ok: true } | { ok: false; content: string };

/**
 * Returns ok when `agentId` names an agent that exists and has not been retired.
 *
 * The message names the remedy rather than only the refusal: a caller that chose a
 * retired clone needs to know that the parent template is the right target, not just
 * that this one is wrong.
 */
export async function requireLiveAssignee(pool: Pool, agentId: string): Promise<AssigneeCheck> {
  const res = await pool.query<{ archived_at: string | null }>(
    'SELECT archived_at FROM agents WHERE agent_id = $1',
    [agentId],
  );
  const row = res.rows[0];
  if (!row) return { ok: false, content: `ERROR: agent ${agentId} does not exist` };
  if (row.archived_at !== null) {
    return {
      ok: false,
      content:
        `ERROR: agent ${agentId} has been retired and cannot take work; ` +
        'assign the task to its parent template agent instead',
    };
  }
  return { ok: true };
}
