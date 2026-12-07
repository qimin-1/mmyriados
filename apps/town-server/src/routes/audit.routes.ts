/**
 * Audit operations: the exception mailbox and the heal ladder.
 *
 * `zone.audit_ops` had no read side — the archive recorded exceptions but the
 * console could not show them, so an isolated failure was invisible until
 * someone ran SQL. These routes expose the ledger and one task's heal history.
 */
import type { FastifyInstance } from 'fastify';
import type { TownServerContext } from '../context.js';

interface ExceptionRow {
  event_id: string | number;
  summary_text: string;
  payload_json: Record<string, unknown>;
  occurred_at: Date;
}

export function registerAuditRoutes(app: FastifyInstance, ctx: TownServerContext): void {
  /** Recent exception-mailbox entries, newest first. */
  app.get('/api/audit/exceptions', async (request) => {
    const q = request.query as { limit?: string };
    const limit = Math.min(200, Math.max(1, Number(q.limit ?? 50) || 50));

    const res = await ctx.pool.query<ExceptionRow>(
      `SELECT event_id, summary_text, payload_json, occurred_at
         FROM archive_events
        WHERE event_category = 'EXCEPTION_MAILBOX'
        ORDER BY occurred_at DESC
        LIMIT $1`,
      [limit],
    );

    return {
      exceptions: res.rows.map((row) => ({
        event_id: String(row.event_id),
        summary: row.summary_text,
        payload: row.payload_json,
        created_at: row.occurred_at,
      })),
    };
  });

  /**
   * The heal ladder for one task: how many L1 retries it burned, its rework
   * count, and whether it is currently escalated.
   */
  app.get('/api/audit/task/:id/ladder', async (request, reply) => {
    const { id } = request.params as { id: string };
    const res = await ctx.pool.query<{
      task_id: string;
      status: string;
      l1_retry_count: number;
      rework_count: number;
      title: string;
      target_zone_id: string;
    }>(
      `SELECT task_id, status, l1_retry_count, rework_count, title, target_zone_id
         FROM tasks WHERE task_id = $1`,
      [id],
    );
    if (res.rows.length === 0) {
      return reply.code(404).send({ error: 'NOT_FOUND', message: 'Task ' + id + ' not found' });
    }
    const task = res.rows[0]!;

    const activations = await ctx.pool.query<{
      summary_text: string;
      wakeup_source: string;
      status: string;
      created_at: Date;
    }>(
      `SELECT summary_text, wakeup_source, status, created_at
         FROM agent_activation_logs
        WHERE task_id = $1
        ORDER BY created_at DESC
        LIMIT 20`,
      [id],
    );

    return {
      task,
      ladder: {
        l1Retries: task.l1_retry_count,
        maxL1Retries: 3,
        reworks: task.rework_count,
        maxReworks: 3,
        escalated: task.status === 'FAILED_ESCALATED',
      },
      activations: activations.rows,
    };
  });

  /** What the next scheduled sweep will do, so a manual sweep is judgeable. */
  app.get('/api/audit/sweep-preview', async () => {
    const deadRows = await ctx.pool.query<{ count: string }>(
      `SELECT count(*) AS count FROM tasks
        WHERE status IN ('COMPLETED', 'FAILED_ESCALATED')
          AND completed_at < NOW() - INTERVAL '7 days'`,
    );
    // A zombie alarm is an enabled schedule whose zone is paused: it can never
    // fire on its own and would hold a slot forever. Deleted agents cannot occur
    // (the column is NOT NULL with a cascade), so that case is not counted.
    const zombieSchedules = await ctx.pool.query<{ count: string }>(
      `SELECT count(*) AS count FROM agent_schedules s
         JOIN zones z ON z.zone_id = s.zone_id
        WHERE s.enabled = TRUE
          AND s.paused_by_zone = FALSE
          AND z.runtime_status IN ('SLEEPING', 'DISABLED')`,
    );

    return {
      deadRows: Number(deadRows.rows[0]?.count ?? 0),
      zombieSchedules: Number(zombieSchedules.rows[0]?.count ?? 0),
      nextAuditAt: ctx.selfHealing.nextAuditAt().toISOString(),
    };
  });
}
