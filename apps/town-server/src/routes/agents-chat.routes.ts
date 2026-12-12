import crypto from 'node:crypto';
import { withTransaction } from '@ai-town/kernel-core';
import type { ToolDefinition } from '@ai-town/model-router';
import { AgentRoleSchema, ChatModeSchema } from '@ai-town/shared-types';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import type { TownServerContext } from '../context.js';
import {
  detectCorrection,
  draftCorrectionCard,
  ingestExperienceCandidate,
} from '@ai-town/municipal-zones';

import { ingestAttachments } from '../services/chat-attachments.js';
import { rememberFromConversation } from '../services/memory-routing.js';
import { releaseAgent } from '../services/task-executor-repo.js';
import { queueSidebandDirective } from '../services/sideband-directive.js';
import { produceSidebandReply } from '../services/sideband-reply.js';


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

    /*
     * Each attachment becomes a Depot artifact (content-addressed, `0444`) before the row
     * is written. It used to be stored as base64 in `attachments_json`: up to 8MB per
     * message, never a file, never visible to the model.
     */
    const ingested = await ingestAttachments(ctx.depot, parsed.data.attachments, String(agent['current_zone_id'] ?? 'zone.depot'));
    if (!ingested.ok) {
      return reply.code(400).send({ error: 'ATTACHMENT_REJECTED', message: ingested.reason });
    }
    const storedAttachments = ingested.rows;
    const attachmentBlock = ingested.promptBlock;

    if (mode === 'SIDEBAND') {
      /**
       * Read-only conversational channel.
       *
       * The spec (§8.1 rule 5) asks for two things at once: never touch the
       * running task's context, *and* still answer the owner properly. The
       * first version of this branch satisfied the first half by dropping
       * almost everything into the prompt — no persona, no conversation
       * history, no core memory — and then instructed the model to "reply
       * concisely in read-only status mode". The model complied and echoed a
       * status line for every question, which reads as a broken assistant.
       *
       * Everything below is read-only: three SELECTs and nothing else. No
       * `task_checkpoints` write, no business tool, so a long-running task is
       * untouched while the owner talks to the agent.
       */
      const userMsgRes = await ctx.pool.query<Record<string, unknown>>(
        `INSERT INTO agent_chat_messages
           (agent_id, sender_type, chat_mode, content, attachments_json)
         VALUES ($1, 'USER', 'SIDEBAND', $2, $3::jsonb)
         RETURNING *`,
        [id, scrubbedInput, JSON.stringify(storedAttachments)],
      );
      const userMessage = userMsgRes.rows[0]!;

      /*
       * Announce the attachments on the chat stream (spec §10.2
       * `CHAT_ATTACHMENT`). The upload itself already landed in
       * `attachments_json`; this frame exists so a second browser tab, or the
       * pixel companion app, learns about the attachment without polling the
       * message list. Only sent when there is something to announce.
       */
      if (parsed.data.attachments.length > 0) {
        ctx.wsHub.publishChat('CHAT_ATTACHMENT', {
          agentId: id,
          mode: 'SIDEBAND',
          messageSeq: Number(userMessage['message_seq']),
          attachments: parsed.data.attachments,
        });
      }

      const activeTaskId = agent['active_task_id'] ? String(agent['active_task_id']) : null;
      let taskSnapshot: Record<string, unknown> | null = null;
      let checkpointSnapshot: Record<string, unknown> | null = null;

      /*
       * A correction sent on the read-only channel must still reach the task.
       * SIDEBAND must not rewrite the running context mid-step, so the detected
       * correction is queued as a pending directive instead (next step boundary
       * is where the loop reads that column).
       */
      let queuedDirective = false;
      const sidebandSignal = detectCorrection(scrubbedInput);
      if (sidebandSignal.isCorrection && activeTaskId) {
        queuedDirective = await queueSidebandDirective({
          pool: ctx.pool,
          eventQueue: ctx.eventQueue,
          agentId: id,
          taskId: activeTaskId,
          messageSeq: Number(userMessage['message_seq']),
          text: scrubbedInput,
          signal: sidebandSignal,
          publishVisual: (type, payload) => ctx.wsHub.publishVisual(type, payload),
        });
      }

      const [taskAndCheckpoint, historyRes, memoryRes, zoneRes] = await Promise.all([
        activeTaskId
          ? Promise.all([
              ctx.pool.query<Record<string, unknown>>(
                `SELECT task_id, title, status, target_zone_id, rework_count FROM tasks WHERE task_id = $1`,
                [activeTaskId],
              ),
              ctx.pool.query<Record<string, unknown>>(
                `SELECT step_seq, plan_checklist_json, compacted_summary FROM task_checkpoints WHERE task_id = $1`,
                [activeTaskId],
              ),
            ])
          : Promise.resolve([{ rows: [] }, { rows: [] }] as const),
        // The conversation so far, oldest first, excluding the message just
        // inserted. Without this every turn starts from zero and the agent
        // cannot follow a follow-up question.
        ctx.pool.query<{ sender_type: string; content: string }>(
          `SELECT sender_type, content
             FROM (
               SELECT message_seq, sender_type, content
                 FROM agent_chat_messages
                WHERE agent_id = $1
                ORDER BY message_seq DESC
                LIMIT 12
             ) recent
            ORDER BY message_seq ASC`,
          [id],
        ),
        // Standing self-knowledge the agent already maintains elsewhere.
        ctx.pool.query<{ block_label: string; block_content: string }>(
          `SELECT block_label, block_content
             FROM agent_core_memory_blocks
            WHERE agent_id = $1
            ORDER BY block_label`,
          [id],
        ),
        ctx.pool.query<{ display_name: string }>(
          `SELECT display_name FROM zones WHERE zone_id = $1`,
          [String(agent['current_zone_id'])],
        ),
      ]);

      const [tRes, cpRes] = taskAndCheckpoint;
      taskSnapshot = tRes.rows[0] ?? null;
      checkpointSnapshot = cpRes.rows[0] ?? null;

      const snapshotSummary = {
        agentId: id,
        lifecycleState: String(agent['lifecycle_state']),
        currentZoneId: String(agent['current_zone_id']),
        currentZoneName: zoneRes.rows[0]?.display_name ?? null,
        activeTaskId,
        taskStatus: taskSnapshot ? String(taskSnapshot['status']) : null,
        stepSeq: checkpointSnapshot ? Number(checkpointSnapshot['step_seq']) : null,
      };

      const fallbackSnapshotText =
        `[SIDEBAND 只读快照] 智能体 ${id} 当前处于 ${snapshotSummary.lifecycleState} 状态，` +
        `位于 ${snapshotSummary.currentZoneId}` +
        (snapshotSummary.activeTaskId
          ? `，正在处理工单 ${snapshotSummary.activeTaskId} (${snapshotSummary.taskStatus ?? 'UNKNOWN'} / step ${snapshotSummary.stepSeq ?? 0})。`
          : `，当前无阻塞运行工单。`);

      /*
       * The prompt has three parts, in the order the spec's 6-slot layout
       * calls for: who the agent is (§4.1 persona), what it remembers about
       * itself (core memory blocks), and where it currently stands (snapshot).
       * The snapshot is context, not the topic — the earlier version made it
       * the *whole* instruction, which is why every reply was a status line.
       */
      const persona = String(agent['persona_card'] ?? '').trim();

      const memoryBlock = memoryRes.rows.length
        ? memoryRes.rows
            .map((row) => `- ${row.block_label}: ${row.block_content}`)
            .join('\n')
        : '';

      /*
       * What this agent has learned, from the fact store.
       *
       * The sideband channel read core memory blocks and the task checkpoint but never
       * `memories`, so the one surface meant for a plain conversation was the one place
       * the agent could not recall anything it had written down. Scoped to the agent's
       * own namespace plus the management scope when it has one, newest first — the same
       * rows the executor injects, so the two cannot disagree.
       */
      const memoryNamespace = String(agent['role']) === 'MAYOR'
        ? 'mem:mayor:global'
        : String(agent['role']) === 'ZONE_MANAGER' || String(agent['role']) === 'MINISTRY_DIRECTOR'
          ? 'mem:mgr:' + String(agent['current_zone_id'])
          : 'agent:' + id;
      const recallRes = await ctx.pool
        .query<{ content: string }>(
          `SELECT content FROM memories
            WHERE namespace = $1
            ORDER BY updated_at DESC
            LIMIT 8`,
          [memoryNamespace],
        )
        .catch(() => ({ rows: [] as Array<{ content: string }> }));
      const recallBlock = recallRes.rows
        .map((row) => `- ${row.content.replace(/\s+/g, ' ').slice(0, 200)}`)
        .join('\n');

      const statusLine = snapshotSummary.activeTaskId
        ? `当前工单：${snapshotSummary.activeTaskId}（${snapshotSummary.taskStatus ?? 'UNKNOWN'}，第 ${snapshotSummary.stepSeq ?? 0} 步）`
        : '当前没有在跑的工单，处于空闲状态。';

      /*
       * The plan and the last conclusion, which were selected and then dropped.
       *
       * The checkpoint query has always fetched `plan_checklist_json` and
       * `compacted_summary`; only `step_seq` reached the prompt. Asked "what are you
       * working on", the agent could name a step number but not the plan behind it.
       */
      const rawPlan = checkpointSnapshot?.['plan_checklist_json'];
      let planBlock = '';
      if (rawPlan !== null && rawPlan !== undefined) {
        const items = Array.isArray(rawPlan)
          ? rawPlan.map((item) => (typeof item === 'string' ? item : JSON.stringify(item)))
          : [JSON.stringify(rawPlan)];
        planBlock = items.slice(0, 12).map((item) => `- ${item.slice(0, 160)}`).join('\n');
      }
      const rawSummary = checkpointSnapshot?.['compacted_summary'];
      const summaryBlock =
        typeof rawSummary === 'string' && rawSummary.trim().length > 0
          ? rawSummary.trim().slice(0, 600)
          : '';

      const systemPrompt = [
        persona.length > 0
          ? persona
          : `你是 ${String(agent['display_name'])}，角色是 ${String(agent['role'])}。`,
        memoryBlock.length > 0 ? `\n你长期记住的要点：\n${memoryBlock}` : '',
        recallBlock.length > 0 ? `\n你之前记下的事实：\n${recallBlock}` : '',
        planBlock.length > 0 ? `\n当前计划：\n${planBlock}` : '',
        summaryBlock.length > 0 ? `\n上一段进展的结论：${summaryBlock}` : '',
        `\n你现在的位置：${snapshotSummary.currentZoneId}` +
          (snapshotSummary.currentZoneName ? `（${snapshotSummary.currentZoneName}）` : '') +
          `，状态 ${snapshotSummary.lifecycleState}。`,
        statusLine,
        '\n规则：像正常的同事一样直接回答主人的问题，用中文，简洁自然。',
        '这个通道是只读的：不会打断或修改你正在执行的任务，你也不需要调用任何工具。',
        '只有当主人明确问起你的工作进度时，才提上面的工单信息；其他问题正常聊，不要每次都复述状态。',
      ]
        .filter((part) => part.length > 0)
        .join('\n');

      const historyMessages = historyRes.rows
        // The row just inserted is the current turn and goes in as the user
        // message below, so it must not be repeated here.
        .filter((row, index, all) => !(index === all.length - 1 && row.sender_type === 'USER'))
        .map((row) => ({
          role: row.sender_type === 'USER' ? ('user' as const) : ('assistant' as const),
          content: row.content,
        }));

      // The block rides on the user turn: slot 1 would change the prefix cache per message.
      const llmRequest = {
        modelId: agent['preferred_model_id'] ? String(agent['preferred_model_id']) : undefined,
        routingTag: String(agent['routing_tag'] ?? 'tier:workhorse'),
        messages: [
          { role: 'system' as const, content: systemPrompt },
          ...historyMessages,
          { role: 'user' as const, content: scrubbedInput + attachmentBlock },
        ],
        maxTokens: 1024,
        quotaContext: {
          zoneId: String(agent['current_zone_id']),
          agentId: id,
          isSystemOverhead: false,
        },
      };

      const reply = await produceSidebandReply(
        {
          modelRouter: ctx.modelRouter,
          scrubber: ctx.scrubber,
          publishStage: (stageText) =>
            ctx.wsHub.publishChat('CHAT_STAGE', { agentId: id, mode: 'SIDEBAND', stageText }),
          publishDelta: (delta, reasoningChars) =>
            ctx.wsHub.publishChat('CHAT_DELTA', { agentId: id, mode: 'SIDEBAND', delta, reasoningChars }),
          log: {
            warn: (payload, msg) => request.log.warn(payload, msg),
            error: (payload, msg) => request.log.error(payload, msg),
          },
          chatTools: (ctx.chatToolDefinitions?.() ?? []) as unknown as readonly ToolDefinition[],
          ...(ctx.runChatTool ? { runChatTool: (call) => ctx.runChatTool!(call) } : {}),
        },
        {
          agentId: id,
          agentRow: agent as Record<string, unknown>,
          activeTaskId,
          baseRequest: llmRequest,
          fallbackSnapshotText: fallbackSnapshotText,
        },
      );
      const { replyText, tokensUsed } = reply;

      // Fire-and-forget: the owner must not wait on a second model call to see a reply.
      void rememberFromConversation(ctx.factExtractor, agent, scrubbedInput, replyText);

      const replyMsgRes = await ctx.pool.query<Record<string, unknown>>(
        `INSERT INTO agent_chat_messages
           (agent_id, sender_type, chat_mode, content, tokens_used)
         VALUES ($1, 'AGENT', 'SIDEBAND', $2, $3)
         RETURNING *`,
        [id, replyText, tokensUsed],
      );
      const replyMessage = replyMsgRes.rows[0]!;

      /*
       * What went into the prompt, in a form the owner can check.
       *
       * The owner asked why an agent answers the way it does; without this the
       * only way to know is to read the database. The block carries the sources
       * (persona present or not, each memory block by label, how many prior
       * turns were replayed, where the agent stands) and character counts rather
       * than the raw text — enough to see the basis of an answer without
       * shipping the whole system prompt to the browser on every turn.
       */
      const contextPreview = {
        persona: {
          present: persona.length > 0,
          chars: persona.length,
          displayName: String(agent['display_name']),
          role: String(agent['role']),
        },
        memoryBlocks: memoryRes.rows.map((row) => ({
          label: row.block_label,
          chars: row.block_content.length,
          hasContent: row.block_content.trim().length > 0,
        })),
        historyTurns: historyMessages.length,
        snapshot: snapshotSummary,
        promptChars: systemPrompt.length,
        maxTokens: 1024,
      };

      ctx.wsHub.publishChat('CHAT_DONE', {
        agentId: id,
        mode: 'SIDEBAND',
        message: replyMessage,
        contextPreview,
      });

      return {
        ok: true,
        mode: 'SIDEBAND',
        userMessage,
        replyMessage,
        snapshot: snapshotSummary,
        contextPreview,
        queuedDirective,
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
        [id, scrubbedInput, JSON.stringify(storedAttachments)],
      );
      const userMessage = userMsgRes.rows[0]!;

      let targetTaskId: string | null = agent['active_task_id']
        ? String(agent['active_task_id'])
        : null;
      /*
       * `agents.active_task_id` can outlive the task it names: a run that ends
       * through the reviewer path leaves the pointer behind, and the checkpoint
       * write below then hits the FK — the whole message 500s before the event
       * is even queued, so the chat looks alive but every directive is lost.
       * A pointer to nothing is not a target; clear it and look for real work.
       */
      if (targetTaskId) {
        const stillThere = await client.query(
          `SELECT 1 FROM tasks
            WHERE task_id = $1 AND status NOT IN ('COMPLETED', 'FAILED_ESCALATED')`,
          [targetTaskId],
        );
        if (stillThere.rowCount === 0) {
          await client.query(
            `UPDATE agents SET active_task_id = NULL
              WHERE agent_id = $1 AND active_task_id = $2`,
            [id, targetTaskId],
          );
          targetTaskId = null;
        }
      }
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
        // The block rides along: a correction sent with a screenshot used to reach the worker
        // as bare text, with the file stored and never mentioned.
        const directiveEntry = JSON.stringify([
          {
            messageSeq: Number(userMessage['message_seq']),
            text: scrubbedInput + attachmentBlock,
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
          // The block rides in the event too: a DIRECTIVE to an idle agent builds its task from
          // this payload alone, and the attachments were otherwise never mentioned (measured).
          directiveText: scrubbedInput + attachmentBlock,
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

    // Same announcement as the SIDEBAND path, emitted after the transaction so
    // subscribers never see an attachment that could still roll back.
    if (parsed.data.attachments.length > 0) {
      ctx.wsHub.publishChat('CHAT_ATTACHMENT', {
        agentId: id,
        mode: 'DIRECTIVE',
        messageSeq: Number(directiveResult.userMessage['message_seq']),
        attachments: parsed.data.attachments,
      });
    }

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
        void ingestExperienceCandidate(
          ctx.pool,
          ctx.sanitizer,
          {
            scopeZoneId: String(agent['current_zone_id'] ?? 'zone.citadel'),
            ...draftCorrectionCard(scrubbedInput, {
              agentRole: String(agent['role']),
              zoneId: String(agent['current_zone_id'] ?? 'zone.citadel'),
            }),
            // Drafted from the message text alone, so it needs a human (or a later
            // model pass) to sharpen — never auto-trusted as an iron law.
            confidenceScore: 0.5,
            sourceTaskIds: [],
          },
          { scrubber: ctx.scrubber, embed: ctx.embedQuery },
        ).catch((err: unknown) => {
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
}
