import crypto from 'node:crypto';
import { withTransaction } from '@ai-town/kernel-core';
import { NoHealthyModelError } from '@ai-town/model-router';
import { AgentRoleSchema, ChatModeSchema } from '@ai-town/shared-types';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import type { TownServerContext } from '../context.js';
import {
  detectCorrection,
  draftCorrectionCard,
  ingestExperienceCandidate,
} from '@ai-town/municipal-zones';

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
  routing_tag: z.string().max(32).optional(),
  preferred_model_id: z.string().max(96).nullable().optional(),
  pinned_zone_id: z.string().max(64).nullable().optional(),
  persona_card: z.string().min(1).optional(),
});

const PostAgentMessageSchema = z.object({
  content: z.string().trim().min(1).max(16000),
  mode: ChatModeSchema.default('SIDEBAND'),
  attachments: z.array(z.unknown()).default([]),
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
    const res = await ctx.pool.query(`SELECT * FROM agents ORDER BY created_at ASC, agent_id ASC`);
    return { agents: res.rows };
  });

  app.post('/api/agents', async (request, reply) => {
    const parsed = CreateAgentSchema.safeParse(request.body);
    if (!parsed.success) {
      return reply.code(400).send({ error: 'INVALID_INPUT', issues: parsed.error.issues });
    }
    const d = parsed.data;
    const res = await ctx.pool.query(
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

  app.get('/api/agents/:id/messages', async (request, reply) => {
    const { id } = request.params as { id: string };
    const q = request.query as { limit?: string; before_seq?: string };
    const limit = Math.max(1, Math.min(100, Number(q.limit ?? 15) || 15));
    const beforeSeq = q.before_seq ? Number(q.before_seq) : null;

    const agentExists = await ctx.pool.query(`SELECT 1 FROM agents WHERE agent_id = $1`, [id]);
    if (agentExists.rowCount === 0) {
      return reply.code(404).send({ error: 'NOT_FOUND', message: `Agent ${id} not found` });
    }

    const res = beforeSeq !== null && Number.isFinite(beforeSeq)
      ? await ctx.pool.query<Record<string, unknown>>(
          `SELECT * FROM agent_chat_messages
           WHERE agent_id = $1 AND message_seq < $2
           ORDER BY message_seq DESC
           LIMIT $3`,
          [id, beforeSeq, limit + 1],
        )
      : await ctx.pool.query<Record<string, unknown>>(
          `SELECT * FROM agent_chat_messages
           WHERE agent_id = $1
           ORDER BY message_seq DESC
           LIMIT $2`,
          [id, limit + 1],
        );

    const hasMore = res.rows.length > limit;
    const pageRows = res.rows.slice(0, limit).reverse();
    const firstRow = pageRows[0];
    const nextBeforeSeq = firstRow ? Number(firstRow['message_seq']) : null;

    return {
      agentId: id,
      messages: pageRows,
      hasMore,
      nextBeforeSeq,
    };
  });

  app.post('/api/agents/:id/messages', async (request, reply) => {
    const { id } = request.params as { id: string };
    const parsed = PostAgentMessageSchema.safeParse(request.body);
    if (!parsed.success) {
      return reply.code(400).send({ error: 'INVALID_INPUT', issues: parsed.error.issues });
    }

    const agentRes = await ctx.pool.query<Record<string, unknown>>(
      `SELECT * FROM agents WHERE agent_id = $1`,
      [id],
    );
    const agent = agentRes.rows[0];
    if (!agent) {
      return reply.code(404).send({ error: 'NOT_FOUND', message: `Agent ${id} not found` });
    }

    const scrubbedInput = ctx.scrubber.scrub(parsed.data.content);
    const mode = parsed.data.mode;

    if (mode === 'SIDEBAND') {
      // Strictly read-only snapshot path: NEVER mutates task_checkpoints
      const userMsgRes = await ctx.pool.query<Record<string, unknown>>(
        `INSERT INTO agent_chat_messages
           (agent_id, sender_type, chat_mode, content, attachments_json)
         VALUES ($1, 'USER', 'SIDEBAND', $2, $3::jsonb)
         RETURNING *`,
        [id, scrubbedInput, JSON.stringify(parsed.data.attachments)],
      );
      const userMessage = userMsgRes.rows[0]!;

      const activeTaskId = agent['active_task_id'] ? String(agent['active_task_id']) : null;
      let taskSnapshot: Record<string, unknown> | null = null;
      let checkpointSnapshot: Record<string, unknown> | null = null;

      if (activeTaskId) {
        const [tRes, cpRes] = await Promise.all([
          ctx.pool.query<Record<string, unknown>>(
            `SELECT task_id, title, status, target_zone_id, rework_count FROM tasks WHERE task_id = $1`,
            [activeTaskId],
          ),
          ctx.pool.query<Record<string, unknown>>(
            `SELECT step_seq, plan_checklist_json, compacted_summary FROM task_checkpoints WHERE task_id = $1`,
            [activeTaskId],
          ),
        ]);
        taskSnapshot = tRes.rows[0] ?? null;
        checkpointSnapshot = cpRes.rows[0] ?? null;
      }

      const snapshotSummary = {
        agentId: id,
        lifecycleState: String(agent['lifecycle_state']),
        currentZoneId: String(agent['current_zone_id']),
        activeTaskId,
        taskStatus: taskSnapshot ? String(taskSnapshot['status']) : null,
        stepSeq: checkpointSnapshot ? Number(checkpointSnapshot['step_seq']) : null,
      };

      let replyText =
        `[SIDEBAND 只读快照] 智能体 ${id} 当前处于 ${snapshotSummary.lifecycleState} 状态，` +
        `位于 ${snapshotSummary.currentZoneId}` +
        (snapshotSummary.activeTaskId
          ? `，正在处理工单 ${snapshotSummary.activeTaskId} (${snapshotSummary.taskStatus ?? 'UNKNOWN'} / step ${snapshotSummary.stepSeq ?? 0})。`
          : `，当前无阻塞运行工单。`);
      let tokensUsed = 0;

      const systemPrompt =
        `You are ${String(agent['display_name'])} (${String(agent['role'])}). ` +
        `Reply concisely in SIDEBAND read-only status mode based on snapshot: ${JSON.stringify(snapshotSummary)}.`;
      const llmRequest = {
        modelId: agent['preferred_model_id'] ? String(agent['preferred_model_id']) : undefined,
        routingTag: String(agent['routing_tag'] ?? 'tier:workhorse'),
        messages: [
          { role: 'system' as const, content: systemPrompt },
          { role: 'user' as const, content: scrubbedInput },
        ],
        maxTokens: 256,
        quotaContext: {
          zoneId: String(agent['current_zone_id']),
          agentId: id,
          isSystemOverhead: false,
        },
      };

      // Stage pulse so the 3D scene shows the agent thinking immediately.
      ctx.wsHub.publishChat('CHAT_STAGE', {
        agentId: id,
        mode: 'SIDEBAND',
        stageText: '旁路只读快照推理中',
      });

      let streamedText = '';
      let reasoningChars = 0;
      try {
        const streamed = await ctx.modelRouter.chatCompletionStream({
          ...llmRequest,
          onDelta: (delta) => {
            if (delta.reasoning) reasoningChars += delta.reasoning.length;
            if (!delta.text) return;
            const piece = ctx.scrubber.scrub(delta.text);
            if (!piece) return;
            streamedText += piece;
            ctx.wsHub.publishChat('CHAT_DELTA', {
              agentId: id,
              mode: 'SIDEBAND',
              delta: piece,
              reasoningChars,
            });
          },
        });
        if (streamed.text) replyText = streamedText;
        tokensUsed = streamed.usage.totalTokens;
      } catch (streamErr) {
        // Streaming is the preferred transport, not a requirement: log the
        // transport failure, then fall back to the blocking call so SIDEBAND
        // stays responsive on non-SSE upstreams.
        const streamReason = streamErr instanceof Error ? streamErr.message : String(streamErr);
        ctx.wsHub.publishChat('CHAT_STAGE', {
          agentId: id,
          mode: 'SIDEBAND',
          stageText: '流式不可用，回退阻塞式推理',
        });
        request.log.warn({ agentId: id, streamReason }, 'sidestream failed, falling back');
        try {
          const llmRes = await ctx.modelRouter.chatCompletion(llmRequest);
          if (llmRes.message.content) {
            replyText = ctx.scrubber.scrub(llmRes.message.content);
            ctx.wsHub.publishChat('CHAT_DELTA', {
              agentId: id,
              mode: 'SIDEBAND',
              delta: replyText,
            });
          }
          tokensUsed = llmRes.usage.totalTokens;
        } catch (err) {
          if (!(err instanceof NoHealthyModelError)) {
            // Non-fatal fallback to snapshot summary so SIDEBAND always stays responsive
          }
        }
      }

      const replyMsgRes = await ctx.pool.query<Record<string, unknown>>(
        `INSERT INTO agent_chat_messages
           (agent_id, sender_type, chat_mode, content, tokens_used)
         VALUES ($1, 'AGENT', 'SIDEBAND', $2, $3)
         RETURNING *`,
        [id, replyText, tokensUsed],
      );
      const replyMessage = replyMsgRes.rows[0]!;

      ctx.wsHub.publishChat('CHAT_DONE', {
        agentId: id,
        mode: 'SIDEBAND',
        message: replyMessage,
      });

      return {
        ok: true,
        mode: 'SIDEBAND',
        userMessage,
        replyMessage,
        snapshot: snapshotSummary,
      };
    }

    // Spec 8.3 #11: a correction in chat becomes a sanitized experience card.
    // Detected before the transaction so the (cheap) marker scan is not inside
    // the lock, and ingested after commit so a slow sanitizer cannot hold it.
    const correctionSignal = detectCorrection(scrubbedInput);

    // DIRECTIVE path: append to task_checkpoints.pending_user_directives & queue urgent wakeup
    const directiveResult = await withTransaction(ctx.pool, async (client) => {
      const userMsgRes = await client.query<Record<string, unknown>>(
        `INSERT INTO agent_chat_messages
           (agent_id, sender_type, chat_mode, content, attachments_json)
         VALUES ($1, 'USER', 'DIRECTIVE', $2, $3::jsonb)
         RETURNING *`,
        [id, scrubbedInput, JSON.stringify(parsed.data.attachments)],
      );
      const userMessage = userMsgRes.rows[0]!;

      let targetTaskId: string | null = agent['active_task_id']
        ? String(agent['active_task_id'])
        : null;
      if (!targetTaskId) {
        const latestTask = await client.query<{ task_id: string }>(
          `SELECT task_id FROM tasks
           WHERE assigned_agent_id = $1 AND status NOT IN ('COMPLETED', 'FAILED_ESCALATED')
           ORDER BY created_at DESC LIMIT 1`,
          [id],
        );
        targetTaskId = latestTask.rows[0]?.task_id ?? null;
      }

      if (targetTaskId) {
        const directiveEntry = JSON.stringify([
          {
            messageSeq: Number(userMessage['message_seq']),
            text: scrubbedInput,
            receivedAt: new Date().toISOString(),
          },
        ]);
        await client.query(
          `INSERT INTO task_checkpoints
             (task_id, step_seq, last_step_idempotency, pending_user_directives)
           VALUES ($1, 0, $2, $3::jsonb)
           ON CONFLICT (task_id) DO UPDATE
           SET pending_user_directives = task_checkpoints.pending_user_directives || $3::jsonb,
               updated_at = NOW()`,
          [targetTaskId, crypto.randomUUID(), directiveEntry],
        );
      }

      const ev = await ctx.eventQueue.enqueueEvent(client, {
        eventType: 'USER_DIRECTIVE',
        targetAgentId: id,
        urgent: true,
        priority: 100,
        payload: {
          messageSeq: Number(userMessage['message_seq']),
          taskId: targetTaskId,
          directiveText: scrubbedInput,
        },
      });

      return { userMessage, targetTaskId, eventId: ev.eventId };
    });

    ctx.wsHub.publishChat('CHAT_STAGE', {
      agentId: id,
      mode: 'DIRECTIVE',
      taskId: directiveResult.targetTaskId,
      queuedEventId: directiveResult.eventId,
    });

    if (correctionSignal.isCorrection) {
      // Skip exact repeats: the same correction sent twice is one lesson, and
      // duplicates would each occupy a pre-task Top-6 slot.
      const alreadyLearned = await ctx.pool
        .query(
          `SELECT 1 FROM experience_playbooks
            WHERE scope_zone_id = $1 AND pitfall_warning = $2
            LIMIT 1`,
          [
            String(agent['current_zone_id'] ?? 'zone.citadel'),
            scrubbedInput.slice(0, 200),
          ],
        )
        .then((res) => (res.rowCount ?? 0) > 0)
        .catch(() => false);

      if (!alreadyLearned) {
        // Best-effort: a failed card write must not fail the directive itself.
        void ingestExperienceCandidate(ctx.pool, ctx.sanitizer, {
        scopeZoneId: String(agent['current_zone_id'] ?? 'zone.citadel'),
        ...draftCorrectionCard(scrubbedInput, {
          agentRole: String(agent['role']),
          zoneId: String(agent['current_zone_id'] ?? 'zone.citadel'),
        }),
        // Drafted from the message text alone, so it needs a human (or a later
        // model pass) to sharpen — never auto-trusted as an iron law.
        confidenceScore: 0.5,
        sourceTaskIds: [],
        }).catch((err: unknown) => {
          request.log.warn(
            { agentId: id, reason: err instanceof Error ? err.message : String(err) },
            'correction card ingest failed',
          );
        });

        ctx.wsHub.publishVisual('CORRECTION_CAPTURED', {
          agentId: id,
          score: correctionSignal.score,
          matchedMarkers: correctionSignal.matchedMarkers,
        });
      }
    }

    return {
      ok: true,
      mode: 'DIRECTIVE',
      userMessage: directiveResult.userMessage,
      taskId: directiveResult.targetTaskId,
      queuedEventId: directiveResult.eventId,
      queuedWakeup: true,
    };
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
    if (activeTaskId) {
      await ctx.pool.query(
        `UPDATE tasks SET status = 'FAILED_ESCALATED', completed_at = NOW()
         WHERE task_id = $1 AND status NOT IN ('COMPLETED', 'FAILED_ESCALATED')`,
        [activeTaskId],
      );
    }

    await ctx.pool.query(
      `UPDATE zone_leases SET released_at = NOW() WHERE agent_id = $1 AND released_at IS NULL`,
      [id],
    );
    await ctx.pool.query(
      `UPDATE agents
       SET lifecycle_state = 'IDLE', active_task_id = NULL, pinned_zone_id = NULL,
           waiting_for_zone_id = NULL, queued_since = NULL, current_zone_id = home_zone_id
       WHERE agent_id = $1`,
      [id],
    );

    ctx.wsHub.publishVisual('AGENT_STATE_CHANGED', { agentId: id, lifecycleState: 'IDLE' });
    return { ok: true, agentId: id, abortedTaskId: activeTaskId };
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
}
