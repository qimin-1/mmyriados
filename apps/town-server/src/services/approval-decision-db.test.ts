/**
 * The deciding writes have to share one transaction.
 *
 * Measured before the fix: `decideApprovalTx` issued four independent `pool.query` statements.
 * A failure after the first left the approval `APPROVED` with the task still parked, and the
 * route could not retry it — the deciding UPDATE is guarded by `status = 'PENDING'`.
 *
 * The unit suite above uses a stub pool, so it can only assert statement shape. This suite
 * runs the real function against a real PostgreSQL and proves the rollback: when a later
 * statement fails, the approval row is still `PENDING`.
 */
import { describe, expect, it } from 'vitest';

import { decideApprovalTx } from './approval-decision.js';

const url = process.env['TEST_DATABASE_URL'];

describe.runIf(Boolean(url))('the approval decision, against a real database', () => {
  it('rolls the deciding UPDATE back when a later write fails', async () => {
    const { default: pg } = await import('pg');
    const pool = new pg.Pool({ connectionString: url });
    const approvalId = '00000000-0000-4000-8000-0000000ac101';
    // A task id that does not exist: the task UPDATE is a no-op, so the failure comes from
    // the agent write being pointed at a column value the schema refuses.
    const taskId = '00000000-0000-4000-8000-0000000ac102';

    try {
      await pool.query('DELETE FROM approval_requests WHERE approval_id = $1', [approvalId]);
      await pool.query('DELETE FROM tasks WHERE task_id = $1', [taskId]);
      /*
       * The test database is migrated but not seeded, so the agent the task points at has to
       * exist here. Same shape the other integration suites use.
       */
      await pool.query(
        `INSERT INTO agents (agent_id, display_name, role, home_zone_id, current_zone_id,
                             lifecycle_state, persona_card)
         VALUES ('approval-tx-probe', 'approval tx', 'MAYOR', 'zone.citadel', 'zone.citadel',
                 'IDLE', 'test')
         ON CONFLICT (agent_id) DO NOTHING`,
      );
      // `approval_requests.task_id` has a foreign key, so the task has to exist first.
      await pool.query(
        `INSERT INTO tasks (task_id, target_zone_id, assigned_agent_id, title, objective_spec,
                            priority, status, rework_count, l1_retry_count, virtual_token_limit,
                            tokens_consumed)
         VALUES ($1, 'zone.citadel', 'approval-tx-probe', 'approval tx probe', '{}'::jsonb, 50,
                 'SUSPENDED_APPROVAL', 0, 0, 1000, 0)`,
        [taskId],
      );
      await pool.query(
        `INSERT INTO approval_requests
           (approval_id, task_id, agent_id, zone_id, risk_category, action_summary,
            frozen_call_args, status)
         VALUES ($1, $2, 'approval-tx-probe', 'zone.citadel', 'TEST', 'tx rollback probe', '{}'::jsonb, 'PENDING')`,
        [approvalId, taskId],
      );

      /*
       * A pool whose client throws on the last statement of the walk. The deciding UPDATE has
       * already run by then, so a rollback is the only thing that can keep the row PENDING.
       */
      let statements = 0;
      const pool2 = {
        query: pool.query.bind(pool),
        connect: async () => {
          const client = await pool.connect();
          return {
            query: async (text: string, values?: unknown[]) => {
              statements += 1;
              if (text.includes('UPDATE agents SET lifecycle_state')) {
                throw new Error('injected failure on the agent write');
              }
              return values === undefined ? client.query(text) : client.query(text, values);
            },
            release: () => client.release(),
          };
        },
      };

      const result = await decideApprovalTx({
        pool: pool2 as never,
        approvalId,
        decision: 'APPROVED',
        decidedBy: 'tx-probe',
      }).catch((err: unknown) => ({ ok: false, reason: String(err) }));

      expect(result.ok).toBe(false);
      expect(statements).toBeGreaterThan(1);
      const after = await pool.query<{ status: string }>(
        'SELECT status FROM approval_requests WHERE approval_id = $1',
        [approvalId],
      );
      // Rolled back: the row is exactly as it was.
      expect(after.rows[0]?.status).toBe('PENDING');
    } finally {
      await pool.query('DELETE FROM approval_requests WHERE approval_id = $1', [approvalId]);
      await pool.query('DELETE FROM tasks WHERE task_id = $1', [taskId]);
      await pool.end();
    }
  });
});
