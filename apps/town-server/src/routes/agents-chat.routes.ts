import { registerAgentMessageRoutes } from './agent-messages.routes.js';
import { AgentRoleSchema } from '@ai-town/shared-types';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import type { TownServerContext } from '../context.js';
import { releaseAgent } from '../services/task-executor-repo.js';


const CreateAgentSchema = z.object({
  agent_id: z.string().min(1).max(64),
  display_name: z.string().min(1).max(64),
  role: AgentRoleSchema,
  ministry_group: z.string().max(64).nullable().optional(),
  home_zone_id: z.string().min(1).max(64),
  routing_tag: z.string().max(32).default('tier:workhorse'),
  preferred_model_id: z.string().max(96).nullable().optional(),
  persona_card: z.string().min(1),
});

const PatchAgentSchema = z.object({
  display_name: z.string().min(1).max(64).optional(),
  role: AgentRoleSchema.optional(),
  home_zone_id: z.string().min(1).max(64).optional(),
  supervisor_id: z.string().min(1).max(64).nullable().optional(),
  routing_tag: z.string().max(32).optional(),
  preferred_model_id: z.string().max(96).nullable().optional(),
  pinned_zone_id: z.string().max(64).nullable().optional(),
  persona_card: z.string().min(1).optional(),
});


const UpdatePromptSchema = z.object({
  activePromptText: z.string().min(1),
  displayName: z.string().min(1).max(128).optional(),
});

export function registerAgentsChatRoutes(
  app: FastifyInstance,
  ctx: TownServerContext,
): void {
  app.get('/api/agents', async () => {
    // Archived tide clones stay in the table for history; they are not staff.
    const res = await ctx.pool.query(
      `SELECT * FROM agents WHERE archived_at IS NULL ORDER BY created_at ASC, agent_id ASC`,
    );
    return { agents: res.rows };
  });

  app.post('/api/agents', async (request, reply) => {
    const parsed = CreateAgentSchema.safeParse(request.body);
    if (!parsed.success) {
      return reply.code(400).send({ error: 'INVALID_INPUT', issues: parsed.error.issues });
    }
    const d = parsed.data;
    let res;
    try {
      res = await ctx.pool.query(
        `INSERT INTO agents
           (agent_id, display_name, role, ministry_group, home_zone_id, current_zone_id,
            routing_tag, preferred_model_id, persona_card)
         VALUES ($1, $2, $3, $4, $5, $5, $6, $7, $8)
         RETURNING *`,
        [
          d.agent_id,
          d.display_name,
          d.role,
          d.ministry_group ?? null,
          d.home_zone_id,
          d.routing_tag,
          d.preferred_model_id ?? null,
          d.persona_card,
        ],
      );
    } catch (err) {
      if ((err as { code?: string }).code === '23505') {
        return reply.code(409).send({ error: 'AGENT_EXISTS', message: `Agent ${d.agent_id} already exists` });
      }
      throw err;
    }
    return reply.code(201).send({ agent: res.rows[0] });
  });

  app.patch('/api/agents/:id', async (request, reply) => {
    const { id } = request.params as { id: string };
    const parsed = PatchAgentSchema.safeParse(request.body);
    if (!parsed.success) {
      return reply.code(400).send({ error: 'INVALID_INPUT', issues: parsed.error.issues });
    }
    const updates: string[] = [];
    const values: unknown[] = [id];
    let idx = 2;
    for (const [k, v] of Object.entries(parsed.data)) {
      if (v !== undefined) {
        updates.push(`${k} = $${idx}`);
        values.push(v);
        idx += 1;
      }
    }
    if (updates.length === 0) {
      const cur = await ctx.pool.query(`SELECT * FROM agents WHERE agent_id = $1`, [id]);
      if (cur.rowCount === 0) return reply.code(404).send({ error: 'NOT_FOUND' });
      return { agent: cur.rows[0] };
    }
    const res = await ctx.pool.query(
      `UPDATE agents SET ${updates.join(', ')} WHERE agent_id = $1 RETURNING *`,
      values,
    );
    if (res.rowCount === 0) {
      return reply.code(404).send({ error: 'NOT_FOUND', message: `Agent ${id} not found` });
    }
    return { agent: res.rows[0] };
  });

  app.post('/api/agents/:id/recall', async (request, reply) => {
    const { id } = request.params as { id: string };
    const res = await ctx.pool.query(
      `UPDATE agents
       SET current_zone_id = home_zone_id,
           pinned_zone_id = NULL,
           waiting_for_zone_id = NULL,
           queued_since = NULL,
           lifecycle_state = CASE
             WHEN lifecycle_state IN ('DISPATCHED', 'CONNECTING') THEN 'IDLE'
             ELSE lifecycle_state
           END
       WHERE agent_id = $1
       RETURNING *`,
      [id],
    );
    if (res.rowCount === 0) {
      return reply.code(404).send({ error: 'NOT_FOUND', message: `Agent ${id} not found` });
    }
    ctx.wsHub.publishVisual('AGENT_STATE_CHANGED', {
      agentId: id,
      currentZoneId: res.rows[0]['current_zone_id'],
      lifecycleState: res.rows[0]['lifecycle_state'],
    });
    return { ok: true, agent: res.rows[0] };
  });

  app.post('/api/agents/:id/abort', async (request, reply) => {
    const { id } = request.params as { id: string };
    const res = await ctx.pool.query<Record<string, unknown>>(
      `SELECT agent_id, active_task_id, lifecycle_state FROM agents WHERE agent_id = $1`,
      [id],
    );
    const agent = res.rows[0];
    if (!agent) {
      return reply.code(404).send({ error: 'NOT_FOUND', message: `Agent ${id} not found` });
    }

    const activeTaskId = agent['active_task_id'] ? String(agent['active_task_id']) : null;

    // Cancel first. Marking the task FAILED_ESCALATED does not stop a model call
    // that is already in flight, and that call used to keep running (and keep
    // writing) until it returned on its own.
    const cancelled = ctx.abortAgent?.(id) ?? false;

    if (activeTaskId) {
      await ctx.pool.query(
        `UPDATE tasks SET status = 'FAILED_ESCALATED', completed_at = NOW()
         WHERE task_id = $1 AND status NOT IN ('COMPLETED', 'FAILED_ESCALATED')`,
        [activeTaskId],
      );
    }

    /*
     * Through `releaseAgent`, not a hand-written pair of UPDATEs.
     *
     * The inline version released the lease but never enqueued `ZONE_SLOT_OPENED`, so the
     * waiter at the door slept through a slot that had just become free. `releaseAgent`
     * does the lease, the agent row and the door wake-up in one transaction.
     */
    await releaseAgent(ctx.pool, id);

    ctx.wsHub.publishVisual('AGENT_STATE_CHANGED', { agentId: id, lifecycleState: 'IDLE' });
    return { ok: true, agentId: id, abortedTaskId: activeTaskId, cancelledInFlight: cancelled };
  });

  // Prompt templates CRUD & reset
  app.get('/api/prompts/:key', async (request, reply) => {
    const { key } = request.params as { key: string };
    const res = await ctx.pool.query(`SELECT * FROM prompt_templates WHERE template_key = $1`, [key]);
    if (res.rowCount === 0) {
      return reply.code(404).send({ error: 'NOT_FOUND', message: `Prompt ${key} not found` });
    }
    return { prompt: res.rows[0] };
  });

  app.put('/api/prompts/:key', async (request, reply) => {
    const { key } = request.params as { key: string };
    const parsed = UpdatePromptSchema.safeParse(request.body);
    if (!parsed.success) {
      return reply.code(400).send({ error: 'INVALID_INPUT', issues: parsed.error.issues });
    }
    const updatedBy = request.townUser?.username ?? 'OWNER';
    const res = await ctx.pool.query(
      `UPDATE prompt_templates
       SET active_prompt_text = $2,
           display_name = COALESCE($3, display_name),
           version_num = version_num + 1,
           last_updated_by = $4,
           updated_at = NOW()
       WHERE template_key = $1
       RETURNING *`,
      [key, parsed.data.activePromptText, parsed.data.displayName ?? null, updatedBy],
    );
    if (res.rowCount === 0) {
      return reply.code(404).send({ error: 'NOT_FOUND', message: `Prompt ${key} not found` });
    }
    return { prompt: res.rows[0] };
  });

  app.post('/api/prompts/:key/reset', async (request, reply) => {
    const { key } = request.params as { key: string };
    const updatedBy = request.townUser?.username ?? 'OWNER';
    const res = await ctx.pool.query(
      `UPDATE prompt_templates
       SET active_prompt_text = factory_default_text,
           version_num = version_num + 1,
           last_updated_by = $2,
           updated_at = NOW()
       WHERE template_key = $1
       RETURNING *`,
      [key, updatedBy],
    );
    if (res.rowCount === 0) {
      return reply.code(404).send({ error: 'NOT_FOUND', message: `Prompt ${key} not found` });
    }
    return { ok: true, prompt: res.rows[0] };
  });

  // Message routes live in their own module (800-line rail).
  registerAgentMessageRoutes(app, ctx);
}
