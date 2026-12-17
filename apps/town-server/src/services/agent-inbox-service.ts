/**
 * V7.2 D54 `agent_inbox` durable directive / instruction inbox.
 *
 * Ensures directives, message retries, and forwarded items arrive idempotently,
 * can be withdrawn cleanly before application (or return 409 CONFLICT once applied),
 * and are drained when the agent starts or settles a task.
 */
import type { Pool } from 'pg';

export interface AgentInboxRow {
  readonly inbox_seq: string | number;
  readonly agent_id: string;
  readonly task_id: string | null;
  readonly source_key: string;
  readonly expected_rev: string | number | null;
  readonly kind: string;
  readonly body_ref: string;
  readonly status: string;
  readonly applied_at: string | null;
  readonly created_at: string;
}

export async function enqueueAgentInbox(
  pool: Pool,
  input: {
    readonly agentId: string;
    readonly taskId?: string | null;
    readonly sourceKey: string;
    readonly expectedRev?: number | null;
    readonly kind?: 'DIRECTIVE' | 'RETRY' | 'REGENERATE' | 'FORWARD' | 'ASSIGN';
    readonly bodyRef: string;
  },
): Promise<AgentInboxRow | null> {
  if (typeof pool?.query !== 'function') return null;
  const res = await pool.query<AgentInboxRow>(
    `INSERT INTO agent_inbox (agent_id, task_id, source_key, expected_rev, kind, body_ref, status)
     VALUES ($1, $2::uuid, $3, $4, $5, $6, 'PENDING')
     ON CONFLICT (agent_id, source_key) DO UPDATE SET body_ref = EXCLUDED.body_ref
     RETURNING *`,
    [
      input.agentId,
      input.taskId ?? null,
      input.sourceKey,
      input.expectedRev ?? null,
      input.kind ?? 'DIRECTIVE',
      input.bodyRef.slice(0, 2000),
    ],
  );
  return res.rows[0] ?? null;
}

export async function withdrawAgentInbox(
  pool: Pool,
  agentId: string,
  sourceKey: string,
): Promise<{ ok: boolean; reason?: 'ALREADY_APPLIED' | 'NOT_FOUND'; row?: AgentInboxRow }> {
  const existing = await pool.query<AgentInboxRow>(
    `SELECT * FROM agent_inbox WHERE agent_id = $1 AND source_key = $2 LIMIT 1`,
    [agentId, sourceKey],
  );
  const row = existing.rows[0];
  if (!row) return { ok: false, reason: 'NOT_FOUND' };
  if (row.status === 'APPLIED') return { ok: false, reason: 'ALREADY_APPLIED', row };
  const upd = await pool.query<AgentInboxRow>(
    `UPDATE agent_inbox SET status = 'WITHDRAWN' WHERE inbox_seq = $1 RETURNING *`,
    [row.inbox_seq],
  );
  return { ok: true, row: upd.rows[0] ?? row };
}

export async function drainPendingInboxForTask(
  pool: Pool,
  agentId: string,
  taskId?: string | null,
): Promise<AgentInboxRow[]> {
  if (typeof pool?.query !== 'function') return [];
  const res = await pool.query<AgentInboxRow>(
    `UPDATE agent_inbox
        SET status = 'APPLIED', applied_at = NOW()
      WHERE inbox_seq IN (
        SELECT inbox_seq FROM agent_inbox
         WHERE agent_id = $1
           AND status = 'PENDING'
           AND ($2::uuid IS NULL OR task_id IS NULL OR task_id = $2::uuid)
         ORDER BY inbox_seq ASC
         LIMIT 50
      )
      RETURNING *`,
    [agentId, taskId ?? null],
  );
  return res.rows;
}
