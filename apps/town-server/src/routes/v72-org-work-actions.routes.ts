import crypto from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import type { TownServerContext } from '../context.js';
import { createCampaign, publishPlan, transitionCampaign } from '../services/campaign-service.js';
import { recordRevisionHistory } from '../services/governance-service.js';
import { insertTask } from '../services/tool-repo-tasks.js';
import { executeAgentMessageV72Action } from '../services/v72-work-actions-service.js';

function asObj(v: unknown): Record<string, unknown> {
  return v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
}

function participantList(v: unknown): string[] {
  if (Array.isArray(v)) {
    return v
      .map((x) =>
        typeof x === 'string'
          ? x.trim()
          : x && typeof x === 'object' && typeof (x as Record<string, unknown>)['agentId'] === 'string'
            ? String((x as Record<string, unknown>)['agentId']).trim()
            : '',
      )
      .filter(Boolean);
  }
  if (typeof v === 'string') return v.split(/[\n,，]/).map((s) => s.trim()).filter(Boolean);
  return [];
}

export function registerV72OrgWorkRoutes(app: FastifyInstance, ctx: TownServerContext): void {
  // ---- Agents CRUD & Duty / Handover ----------------------------------
  app.get('/api/agents/:id', async (request, reply) => {
    const { id } = request.params as { id: string };
    const res = await ctx.pool.query<Record<string, unknown>>(`SELECT * FROM agents WHERE agent_id = $1`, [id]);
    if (!res.rows[0]) return reply.code(404).send({ error: 'NOT_FOUND' });
    return { agent: res.rows[0] };
  });

  app.delete('/api/agents/:id', async (request, reply) => {
    const { id } = request.params as { id: string };
    const res = await ctx.pool.query<Record<string, unknown>>(
      `UPDATE agents SET archived_at = NOW(), retired_at = NOW(), personnel_state = 'RETIRED'
        WHERE agent_id = $1 RETURNING agent_id, archived_at`,
      [id],
    );
    if (!res.rows[0]) return reply.code(404).send({ error: 'NOT_FOUND' });
    return { agent: res.rows[0] };
  });

  app.post('/api/agents/:id/clone', async (request, reply) => {
    const { id } = request.params as { id: string };
    const tmpl = await ctx.pool.query<{ home_zone_id: string; current_zone_id: string; routing_tag: string; persona_card: string }>(
      `SELECT home_zone_id, current_zone_id, routing_tag, persona_card FROM agents WHERE agent_id = $1`,
      [id],
    );
    if (!tmpl.rows[0]) return reply.code(404).send({ error: 'NOT_FOUND' });
    const cloneId = `${id}__clone_${crypto.randomUUID().slice(0, 8)}`.slice(0, 64);
    const ins = await ctx.pool.query<Record<string, unknown>>(
      `INSERT INTO agents (agent_id, display_name, role, parent_template_agent_id, is_ephemeral_clone, home_zone_id, current_zone_id, routing_tag, persona_card)
       VALUES ($1, $2, 'WORKER_NPC', $3, TRUE, $4, $5, $6, $7) RETURNING *`,
      [cloneId, cloneId, id, tmpl.rows[0].home_zone_id, tmpl.rows[0].current_zone_id, tmpl.rows[0].routing_tag, tmpl.rows[0].persona_card],
    );
    return reply.code(201).send({ agent: ins.rows[0] });
  });

  for (const act of ['set-duty', 'return-duty', 'pause', 'resume', 'retire'] as const) {
    app.post(`/api/agents/:id/${act}`, async (request, reply) => {
      const { id } = request.params as { id: string };
      const body = asObj(request.body);
      const nextState =
        act === 'set-duty' ? 'ON_DUTY' : act === 'return-duty' ? 'ON_DUTY' : act === 'pause' ? 'PAUSED' : act === 'retire' ? 'RETIRED' : 'ON_DUTY';
      const res = await ctx.pool.query<Record<string, unknown>>(
        `UPDATE agents
            SET personnel_state = $2::varchar,
                deputy_id = COALESCE($3::varchar, deputy_id),
                archived_at = CASE WHEN $2::varchar = 'RETIRED' THEN NOW() ELSE archived_at END,
                version = version + 1
          WHERE agent_id = $1 RETURNING agent_id, personnel_state, deputy_id, version`,
        [id, nextState, typeof body['deputyId'] === 'string' ? body['deputyId'] : null],
      );
      if (!res.rows[0]) return reply.code(404).send({ error: 'NOT_FOUND' });
      return { agent: res.rows[0], action: act };
    });
  }

  app.post('/api/agents/:id/handover-preview', async (request, reply) => {
    const { id } = request.params as { id: string };
    const agentRes = await ctx.pool.query(`SELECT 1 FROM agents WHERE agent_id = $1`, [id]);
    if (agentRes.rowCount === 0) return reply.code(404).send({ error: 'NOT_FOUND' });
    const [openTasks, openSlots, pendingInbox] = await Promise.all([
      ctx.pool.query<Record<string, unknown>>(`SELECT task_id, title, status FROM tasks WHERE assigned_agent_id = $1 AND status IN ('QUEUED','DISPATCHED','RUNNING','VERIFY_PENDING')`, [id]),
      ctx.pool.query<{ cnt: string }>(`SELECT COUNT(*)::text AS cnt FROM slot_reservations WHERE agent_id = $1 AND state = 'ACTIVE'`, [id]).catch(() => ({ rows: [{ cnt: '0' }] })),
      ctx.pool.query<{ cnt: string }>(`SELECT COUNT(*)::text AS cnt FROM agent_inbox WHERE agent_id = $1 AND status = 'PENDING'`, [id]).catch(() => ({ rows: [{ cnt: '0' }] })),
    ]);
    return {
      agentId: id,
      tasksToHandover: openTasks.rows,
      activeSlotCount: Number(openSlots.rows[0]?.cnt ?? 0),
      pendingInboxCount: Number(pendingInbox.rows[0]?.cnt ?? 0),
    };
  });

  app.post('/api/agents/:id/handover', async (request, reply) => {
    const { id } = request.params as { id: string };
    const body = asObj(request.body);
    const toAgentId = String(body['toAgentId'] ?? body['newAgentId'] ?? '').trim();
    if (!toAgentId) return reply.code(400).send({ error: 'toAgentId required' });
    const upd = await ctx.pool.query<{ task_id: string }>(
      `UPDATE tasks SET assigned_agent_id = $2, version = version + 1
        WHERE assigned_agent_id = $1 AND status IN ('QUEUED','DISPATCHED') RETURNING task_id`,
      [id, toAgentId],
    );
    await ctx.pool.query(
      `UPDATE agent_inbox SET agent_id = $2 WHERE agent_id = $1 AND status = 'PENDING'`,
      [id, toAgentId],
    ).catch(() => undefined);
    const movedTasks = upd.rows.map((r) => r.task_id);
    if (movedTasks[0]) {
      const bKey = `handover:${id}:${toAgentId}:${Date.now()}`;
      await ctx.pool.query(
        `INSERT INTO handover_receipts (business_key, consumer_id, owner_ref, payload_ref, payload_hash, state, handled_at, result_ref)
         VALUES ($1, $2, $3, $4, $5, 'HANDLED', NOW(), $6)
         ON CONFLICT (business_key, consumer_id) DO NOTHING`,
        [bKey, toAgentId, id, `tasks:${movedTasks.join(',')}`, bKey, String(body['reason'] ?? `handover ${movedTasks.length} tasks`)],
      ).catch(() => undefined);
    }
    return { fromAgentId: id, toAgentId, movedTasks };
  });

  // ---- Agent Message Actions (§16.2) -----------------------------------
  for (const act of ['withdraw', 'retry', 'bookmark', 'unbookmark', 'regenerate', 'rebind-attachment', 'correct', 'remember', 'to-task', 'to-goal', 'forward'] as const) {
    app.post(`/api/agents/:agentId/messages/:seq/${act}`, async (request, reply) => {
      const { agentId, seq } = request.params as { agentId: string; seq: string };
      const outcome = await executeAgentMessageV72Action(
        ctx.pool,
        ctx.scrubber,
        agentId,
        Number(seq) || 0,
        act,
        asObj(request.body),
        (p, inp) => createCampaign(p, inp) as unknown as Promise<Record<string, unknown>>,
        insertTask,
      );
      return reply.code(outcome.statusCode).send(outcome.payload);
    });
  }

  // ---- Prompts actions (uses revision_history D36) ---------------------
  app.patch('/api/prompts/:id', async (request, reply) => {
    const { id } = request.params as { id: string };
    const body = asObj(request.body);
    const text = String(body['text'] ?? body['activePromptText'] ?? '');
    if (!text) return reply.code(400).send({ error: 'text required' });
    const res = await ctx.pool.query<Record<string, unknown>>(
      `UPDATE prompt_templates
          SET active_prompt_text = $2, version_num = version_num + 1, last_updated_by = $3, updated_at = NOW()
        WHERE template_key = $1 RETURNING template_key, display_name, version_num, updated_at`,
      [id, ctx.scrubber.scrub(text), request.townUser?.username ?? 'OWNER'],
    );
    if (!res.rows[0]) return reply.code(404).send({ error: 'NOT_FOUND' });
    await recordRevisionHistory(ctx.pool, {
      objectRef: `prompt:${id}`,
      rev: Number(res.rows[0]['version_num'] ?? 1),
      diff: { text },
      snapshot: { templateKey: id, text },
      actorRef: request.townUser?.username ?? 'OWNER',
      reason: 'prompt_patch',
    }).catch(() => undefined);
    return { prompt: res.rows[0] };
  });

  app.post('/api/prompts/:id/preview', async (request, reply) => {
    const { id } = request.params as { id: string };
    const res = await ctx.pool.query<Record<string, unknown>>(`SELECT * FROM prompt_templates WHERE template_key = $1`, [id]);
    if (!res.rows[0]) return reply.code(404).send({ error: 'NOT_FOUND' });
    return { preview: res.rows[0], draft: asObj(request.body) };
  });

  app.post('/api/prompts/:id/compare', async (request) => {
    const { id } = request.params as { id: string };
    const revs = await ctx.pool.query<Record<string, unknown>>(
      `SELECT rev, diff, effective_at FROM revision_history WHERE object_ref = $1 ORDER BY rev DESC LIMIT 5`,
      [`prompt:${id}`],
    );
    return { templateKey: id, revisions: revs.rows };
  });

  app.post('/api/prompts/:id/publish', async (request, reply) => {
    const { id } = request.params as { id: string };
    const res = await ctx.pool.query<Record<string, unknown>>(
      `UPDATE prompt_templates SET version_num = version_num + 1, updated_at = NOW()
        WHERE template_key = $1 RETURNING template_key, version_num`,
      [id],
    );
    if (!res.rows[0]) return reply.code(404).send({ error: 'NOT_FOUND' });
    return { prompt: res.rows[0], published: true };
  });

  app.post('/api/prompts/:id/rollback', async (request, reply) => {
    const { id } = request.params as { id: string };
    const res = await ctx.pool.query<Record<string, unknown>>(
      `UPDATE prompt_templates
          SET active_prompt_text = factory_default_text, version_num = version_num + 1, updated_at = NOW()
        WHERE template_key = $1 RETURNING template_key, version_num, active_prompt_text`,
      [id],
    );
    if (!res.rows[0]) return reply.code(404).send({ error: 'NOT_FOUND' });
    return { prompt: res.rows[0], rolledBack: true };
  });

  // ---- Conversations CRUD & actions ------------------------------------
  app.get('/api/conversations/:id', async (request, reply) => {
    const { id } = request.params as { id: string };
    const res = await ctx.pool.query<Record<string, unknown>>(`SELECT * FROM conversations WHERE conversation_id = $1::uuid`, [id]);
    if (!res.rows[0]) return reply.code(404).send({ error: 'NOT_FOUND' });
    return { conversation: res.rows[0] };
  });

  app.patch('/api/conversations/:id', async (request, reply) => {
    const { id } = request.params as { id: string };
    const body = asObj(request.body);
    const incoming = participantList(body['participants'] ?? body['agentId']);
    const res = await ctx.pool.query<Record<string, unknown>>(
      `UPDATE conversations
          SET title = COALESCE($2::text, title),
              participants = CASE WHEN $3::boolean THEN $4::text[] ELSE participants END,
              updated_at = NOW()
        WHERE conversation_id = $1::uuid RETURNING *`,
      [id, typeof body['title'] === 'string' ? body['title'] : null, incoming.length > 0, incoming],
    );
    if (!res.rows[0]) return reply.code(404).send({ error: 'NOT_FOUND' });
    return { conversation: res.rows[0] };
  });

  app.delete('/api/conversations/:id', async (request, reply) => {
    const { id } = request.params as { id: string };
    const res = await ctx.pool.query<Record<string, unknown>>(
      `UPDATE conversations SET archived_at = NOW() WHERE conversation_id = $1::uuid RETURNING conversation_id, archived_at`,
      [id],
    );
    if (!res.rows[0]) return reply.code(404).send({ error: 'NOT_FOUND' });
    return { conversation: res.rows[0] };
  });

  app.post('/api/conversations/:id/invite', async (request, reply) => {
    const { id } = request.params as { id: string };
    const body = asObj(request.body);
    const incoming = participantList(body['participants'] ?? body['agentId']);
    if (incoming.length === 0) return reply.code(400).send({ error: 'agentId or participants required' });
    const cur = await ctx.pool.query<{ participants: unknown }>(
      `SELECT participants FROM conversations WHERE conversation_id = $1::uuid`,
      [id],
    );
    if (!cur.rows[0]) return reply.code(404).send({ error: 'NOT_FOUND' });
    const existing = Array.isArray(cur.rows[0].participants)
      ? (cur.rows[0].participants as unknown[]).filter((x): x is string => typeof x === 'string')
      : [];
    const merged = Array.from(new Set([...existing, ...incoming]));
    const res = await ctx.pool.query<Record<string, unknown>>(
      `UPDATE conversations SET participants = $2::text[], updated_at = NOW()
        WHERE conversation_id = $1::uuid RETURNING *`,
      [id, merged],
    );
    return { conversation: res.rows[0] };
  });

  app.post('/api/conversations/:id/export', async (request, reply) => {
    const { id } = request.params as { id: string };
    const [convRes, msgsRes] = await Promise.all([
      ctx.pool.query<Record<string, unknown>>(`SELECT * FROM conversations WHERE conversation_id = $1::uuid`, [id]),
      ctx.pool.query<Record<string, unknown>>(`SELECT message_seq, agent_id, sender_type, chat_mode, content, created_at FROM agent_chat_messages WHERE conversation_id = $1::uuid ORDER BY message_seq ASC LIMIT 1000`, [id]),
    ]);
    if (!convRes.rows[0]) return reply.code(404).send({ error: 'NOT_FOUND' });
    const sanitizedMessages = msgsRes.rows.map((m) => ({ ...m, content: ctx.scrubber.scrub(String(m['content'] ?? '')) }));
    return { conversation: convRes.rows[0], messageCount: sanitizedMessages.length, messages: sanitizedMessages, exportedAt: new Date().toISOString() };
  });

  // ---- Campaigns PATCH/DELETE & Blackboard entry GET/PATCH -------------
  app.patch('/api/campaigns/:id', async (request, reply) => {
    const { id } = request.params as { id: string };
    const body = asObj(request.body);
    if (body['graph']) {
      const pub = await publishPlan(ctx.pool, id, body['graph'], request.townUser?.username ?? 'OWNER');
      return { campaign: pub.campaign, planVersion: pub.planVersion };
    }
    const toJson = (v: unknown) =>
      v === undefined ? null : typeof v === 'string' ? JSON.stringify({ value: v }) : JSON.stringify(v);
    const budget = body['dailyTokenBudget'] != null && Number.isFinite(Number(body['dailyTokenBudget']))
      ? Math.max(1, Math.trunc(Number(body['dailyTokenBudget'])))
      : null;
    const reviewAt = typeof body['reviewAt'] === 'string' && body['reviewAt'] ? body['reviewAt'] : null;
    const deadline = typeof body['deadline'] === 'string' && body['deadline'] ? body['deadline'] : null;
    const res = await ctx.pool.query<Record<string, unknown>>(
      `UPDATE campaigns
          SET title = COALESCE($2::varchar, title),
              user_raw_goal = COALESCE($3::text, user_raw_goal),
              owner_agent_id = COALESCE($4::varchar, owner_agent_id),
              scope = COALESCE($5::jsonb, scope),
              trigger_spec = COALESCE($6::jsonb, trigger_spec),
              outcome_metrics_json = COALESCE($7::jsonb, outcome_metrics_json),
              stop_rule = COALESCE($8::jsonb, stop_rule),
              notification = COALESCE($9::jsonb, notification),
              daily_token_budget = COALESCE($10::bigint, daily_token_budget),
              review_at = COALESCE($11::timestamptz, review_at),
              deadline = COALESCE($12::timestamptz, deadline),
              version = version + 1,
              updated_at = NOW()
        WHERE campaign_id = $1::uuid RETURNING *`,
      [
        id,
        typeof body['title'] === 'string' ? body['title'] : null,
        typeof body['userRawGoal'] === 'string' ? body['userRawGoal'] : null,
        typeof body['ownerAgentId'] === 'string' ? body['ownerAgentId'] : null,
        body['scope'] !== undefined ? toJson(body['scope']) : null,
        body['triggerSpec'] !== undefined ? toJson(body['triggerSpec']) : null,
        body['outcomeMetrics'] !== undefined ? toJson(body['outcomeMetrics']) : null,
        body['stopRule'] !== undefined ? toJson(body['stopRule']) : null,
        body['notification'] !== undefined ? toJson(body['notification']) : null,
        budget,
        reviewAt,
        deadline,
      ],
    );
    if (!res.rows[0]) return reply.code(404).send({ error: 'NOT_FOUND' });
    return { campaign: res.rows[0] };
  });

  app.delete('/api/campaigns/:id', async (request) => {
    const { id } = request.params as { id: string };
    return { campaign: await transitionCampaign(ctx.pool, id, 'cancel', { reason: 'deleted via REST' }) };
  });

  app.get('/api/campaigns/:id/blackboard/:entryKey', async (request, reply) => {
    const { id, entryKey } = request.params as { id: string; entryKey: string };
    const res = await ctx.pool.query<Record<string, unknown>>(
      `SELECT * FROM campaign_blackboards WHERE campaign_id = $1::uuid AND (entry_key = $2 OR blackboard_id::text = $2)`,
      [id, entryKey],
    );
    if (!res.rows[0]) return reply.code(404).send({ error: 'NOT_FOUND' });
    return { entry: res.rows[0] };
  });

  app.patch('/api/campaigns/:id/blackboard/:entryKey', async (request, reply) => {
    const { id, entryKey } = request.params as { id: string; entryKey: string };
    const body = asObj(request.body);
    const nextContent = body['content'] !== undefined ? body['content'] : body['value'];
    const jsonContent = nextContent === undefined
      ? null
      : typeof nextContent === 'string'
        ? JSON.stringify({ text: nextContent })
        : JSON.stringify(nextContent);
    const nextSource = body['sourceRef'] === undefined
      ? null
      : typeof body['sourceRef'] === 'string'
        ? JSON.stringify({ ref: body['sourceRef'] })
        : JSON.stringify(body['sourceRef']);
    const res = await ctx.pool.query<Record<string, unknown>>(
      `UPDATE campaign_blackboards
          SET content_json = COALESCE($3::jsonb, content_json),
              source_ref = COALESCE($4::jsonb, source_ref),
              version_num = version_num + 1,
              updated_at = NOW()
        WHERE campaign_id = $1::uuid AND (entry_key = $2 OR blackboard_id::text = $2) RETURNING *`,
      [id, entryKey, jsonContent, nextSource],
    );
    if (!res.rows[0]) return reply.code(404).send({ error: 'NOT_FOUND' });
    return { entry: res.rows[0] };
  });

  // ---- Horizons & War Rooms --------------------------------------------
  app.get('/api/horizons/:id', async (request, reply) => {
    const { id } = request.params as { id: string };
    const res = await ctx.pool.query<Record<string, unknown>>(`SELECT * FROM strategic_horizons WHERE horizon_id = $1::uuid`, [id]);
    if (!res.rows[0]) return reply.code(404).send({ error: 'NOT_FOUND' });
    return { horizon: res.rows[0] };
  });

  app.patch('/api/horizons/:id', async (request, reply) => {
    const { id } = request.params as { id: string };
    const body = asObj(request.body);
    const res = await ctx.pool.query<Record<string, unknown>>(
      `UPDATE strategic_horizons SET last_scout_brief = COALESCE($2::text, last_scout_brief), version = version + 1, updated_at = NOW()
        WHERE horizon_id = $1::uuid RETURNING *`,
      [id, typeof body['brief'] === 'string' ? body['brief'] : null],
    );
    if (!res.rows[0]) return reply.code(404).send({ error: 'NOT_FOUND' });
    return { horizon: res.rows[0] };
  });

  app.post('/api/horizons/:id/roll', async (request, reply) => {
    const { id } = request.params as { id: string };
    const res = await ctx.pool.query<Record<string, unknown>>(
      `UPDATE strategic_horizons
          SET h1_current_json = h2_next_ready_json, h2_next_ready_json = h3_long_term_json, roll_count = roll_count + 1, version = version + 1, updated_at = NOW()
        WHERE horizon_id = $1::uuid RETURNING *`,
      [id],
    );
    if (!res.rows[0]) return reply.code(404).send({ error: 'NOT_FOUND' });
    return { horizon: res.rows[0] };
  });

  app.get('/api/war-rooms/:id', async (request, reply) => {
    const { id } = request.params as { id: string };
    const res = await ctx.pool.query<Record<string, unknown>>(`SELECT * FROM war_room_sessions WHERE war_room_id = $1::uuid`, [id]);
    if (!res.rows[0]) return reply.code(404).send({ error: 'NOT_FOUND' });
    return { session: res.rows[0] };
  });

  app.post('/api/war-rooms', async (request, reply) => {
    const body = asObj(request.body);
    const topic = String(body['topic'] ?? '').trim();
    const participants = Array.isArray(body['participants']) ? body['participants'].map(String) : ['mayor', 'sentinel'];
    if (!topic) return reply.code(400).send({ error: 'topic required' });
    const ins = await ctx.pool.query<Record<string, unknown>>(
      `INSERT INTO war_room_sessions (convener_agent_id, participant_ids, topic, status)
       VALUES ($1, $2::text[], $3, 'OPEN') RETURNING *`,
      [String(body['convenerAgentId'] ?? 'mayor'), participants, ctx.scrubber.scrub(topic)],
    );
    return reply.code(201).send({ session: ins.rows[0] });
  });

  for (const act of ['contribute', 'resolve', 'abort'] as const) {
    app.post(`/api/war-rooms/:id/${act}`, async (request, reply) => {
      const { id } = request.params as { id: string };
      const body = asObj(request.body);
      if (act === 'contribute') {
        const res = await ctx.pool.query<Record<string, unknown>>(
          `UPDATE war_room_sessions SET rounds_json = rounds_json || $2::jsonb WHERE war_room_id = $1::uuid AND status = 'OPEN' RETURNING *`,
          [id, JSON.stringify([body])],
        );
        if (!res.rows[0]) return reply.code(409).send({ error: 'WAR_ROOM_NOT_OPEN' });
        return { session: res.rows[0] };
      }
      const nextStatus = act === 'resolve' ? 'RESOLVED' : 'ABORTED';
      const res = await ctx.pool.query<Record<string, unknown>>(
        `UPDATE war_room_sessions SET status = $2, final_resolution = $3::jsonb, closed_at = NOW()
          WHERE war_room_id = $1::uuid AND status = 'OPEN' RETURNING *`,
        [id, nextStatus, JSON.stringify(body)],
      );
      if (!res.rows[0]) return reply.code(409).send({ error: 'WAR_ROOM_NOT_OPEN' });
      return { session: res.rows[0] };
    });
  }
}
