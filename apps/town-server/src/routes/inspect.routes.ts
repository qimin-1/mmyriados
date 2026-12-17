/**
 * Read-only inspection: task history, task evidence, and replay (V7.2 §16: 1870, 1893).
 *
 * These endpoints expose what the town already records instead of inventing a second
 * store: the task row, its single checkpoint, the archive events linked to it, and the
 * verdict evidence the reviewer wrote. Replay over `archive_events` is real but partial —
 * the spec's world snapshots (D75/D76) are not stored, and the response says so rather
 * than pretending a full timeline exists.
 */
import type { FastifyInstance } from 'fastify';
import type { TownServerContext } from '../context.js';

export function registerInspectRoutes(app: FastifyInstance, ctx: TownServerContext): void {
  app.get('/api/tasks/:id/history', async (request, reply) => {
    const { id } = request.params as { id: string };
    const task = await ctx.pool.query(
      `SELECT task_id, campaign_id, run_id, node_id, title, status, target_zone_id,
              assigned_agent_id, reviewer_agent_id, priority, rework_count, l1_retry_count,
              tokens_consumed, virtual_token_limit, created_at, completed_at, due_at
         FROM tasks WHERE task_id = $1`,
      [id],
    );
    if (task.rowCount === 0) return reply.code(404).send({ error: 'NOT_FOUND' });
    const checkpoint = await ctx.pool.query(
      `SELECT step_seq, last_step_idempotency, plan_checklist_json, key_facts_json,
              compacted_summary, pending_async_job_ref, pending_user_directives,
              borrowed_skill_ids, updated_at
         FROM task_checkpoints WHERE task_id = $1`,
      [id],
    );
    const archive = await ctx.pool.query(
      `SELECT event_id, event_category, summary_text, occurred_at
         FROM archive_events WHERE task_id = $1
        ORDER BY occurred_at ASC LIMIT 200`,
      [id],
    );
    return {
      task: task.rows[0],
      // One checkpoint row per task by schema: this is the latest saved step, not a list.
      checkpoint: checkpoint.rows[0] ?? null,
      archiveEvents: archive.rows,
    };
  });

  app.get('/api/tasks/:id/evidence', async (request, reply) => {
    const { id } = request.params as { id: string };
    const task = await ctx.pool.query(
      `SELECT task_id, status, reviewer_agent_id, inspection_evidence,
              output_artifacts, completed_at
         FROM tasks WHERE task_id = $1`,
      [id],
    );
    if (task.rowCount === 0) return reply.code(404).send({ error: 'NOT_FOUND' });
    const row = task.rows[0] as {
      inspection_evidence: unknown;
      output_artifacts: unknown;
      reviewer_agent_id: string | null;
      status: string;
      completed_at: Date | null;
    };
    return {
      taskId: id,
      status: row.status,
      reviewerAgentId: row.reviewer_agent_id,
      completedAt: row.completed_at,
      inspectionEvidence: row.inspection_evidence,
      outputArtifacts: row.output_artifacts,
      // An empty verdict is reported as empty; it is never inferred to have passed.
      hasEvidence:
        Array.isArray(row.inspection_evidence) && row.inspection_evidence.length > 0,
    };
  });

  app.get('/api/replay/events', async (request) => {
    const q = request.query as { from?: string; to?: string; limit?: string; category?: string };
    const clauses: string[] = [];
    const values: unknown[] = [];
    if (q.from) {
      values.push(new Date(q.from));
      clauses.push(`occurred_at >= $${values.length}`);
    }
    if (q.to) {
      values.push(new Date(q.to));
      clauses.push(`occurred_at <= $${values.length}`);
    }
    if (q.category) {
      values.push(q.category);
      clauses.push(`event_category = $${values.length}`);
    }
    const where = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
    values.push(Math.max(1, Math.min(1000, Number(q.limit ?? 200) || 200)));
    const res = await ctx.pool.query(
      `SELECT event_id, event_category, source_id, task_id, summary_text, occurred_at
         FROM archive_events ${where}
        ORDER BY occurred_at ASC LIMIT $${values.length}`,
      values,
    );
    const worldReg = await ctx.pool.query<{ reg: string | null }>(`SELECT to_regclass('world_events')::text AS reg`);
    let worldEvents: unknown[] = [];
    if (worldReg.rows[0]?.reg) {
      const we = await ctx.pool.query<Record<string, unknown>>(
        `SELECT world_seq, stream_epoch, source_key, type, entity_ref, entity_rev, payload, occurred_at
           FROM world_events ORDER BY world_seq ASC LIMIT 200`,
      );
      worldEvents = we.rows;
    }
    return {
      events: res.rows,
      worldEvents,
      readOnly: true,
      capability: {
        snapshots: Boolean(worldReg.rows[0]?.reg),
      },
    };
  });
}
