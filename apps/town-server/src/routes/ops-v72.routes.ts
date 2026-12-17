/**
 * V7.2 Wave 4 operational routes (§16.2):
 *   /api/devices*, /api/sensor-rules*, /api/channels*, /api/handoffs*,
 *   /api/changes*, /api/incidents*, /api/war-rooms*, /api/horizons*,
 *   /api/prompts*, /api/agents/:id/{timeline,set-duty,return-duty,handover*},
 *   /api/schedules/:id/{preview,simulate,clone,pause,resume,skip-next,runs},
 *   /api/telemetry/{activations,costs,resources,outcomes,queue,definitions,export}
 */
import type { FastifyInstance, FastifyReply } from 'fastify';
import { z } from 'zod';
import type { TownServerContext } from '../context.js';
import {
  OpsV72Error,
  applyChangePlan,
  createSensorRule,
  listDeviceInstances,
  listSensorRules,
  openOrBumpIncident,
  previewChangePlan,
  registerDeviceInstance,
  rollbackChangePlan,
  transitionDeviceInstance,
  transitionIncident,
} from '../services/ops-v72-service.js';

function handleErr(reply: FastifyReply, err: unknown): FastifyReply {
  if (err instanceof OpsV72Error) {
    return reply.code(err.status).send({
      error: err.code,
      message: err.message,
      ...(err.detail === undefined ? {} : { detail: err.detail }),
    });
  }
  throw err;
}

export function registerOpsV72Routes(app: FastifyInstance, ctx: TownServerContext): void {
  // ---- Devices (D65/D66) -----------------------------------------------
  app.get('/api/devices', async () => ({ devices: await listDeviceInstances(ctx.pool) }));

  app.post('/api/devices', async (request, reply) => {
    const parsed = z.object({
      deviceId: z.string().trim().min(1).max(64),
      deviceType: z.string().trim().min(1).max(32).default('ANDROID_PIXEL_APP'),
      label: z.string().trim().min(1).max(128),
      groupName: z.string().optional(),
      capability: z.array(z.unknown()).optional(),
      allowed: z.record(z.string(), z.unknown()).optional(),
    }).safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({ error: 'INVALID_INPUT', issues: parsed.error.issues });
    const device = await registerDeviceInstance(ctx.pool, {
      deviceId: parsed.data.deviceId,
      deviceType: parsed.data.deviceType,
      label: parsed.data.label,
      ...(parsed.data.groupName !== undefined ? { groupName: parsed.data.groupName } : {}),
      ...(parsed.data.capability !== undefined ? { capability: parsed.data.capability } : {}),
      ...(parsed.data.allowed !== undefined ? { allowed: parsed.data.allowed } : {}),
    });
    return reply.code(201).send({ device });
  });

  for (const [act, st] of [
    ['pause', 'PAUSED'],
    ['resume', 'ACTIVE'],
    ['revoke', 'REVOKED'],
  ] as const) {
    app.post(`/api/devices/:id/${act}`, async (request, reply) => {
      const { id } = request.params as { id: string };
      try {
        return { device: await transitionDeviceInstance(ctx.pool, id, st) };
      } catch (err) {
        return handleErr(reply, err);
      }
    });
  }

  app.get('/api/devices/:id/events', async (request) => {
    const { id } = request.params as { id: string };
    const res = await ctx.pool.query<Record<string, unknown>>(
      `SELECT * FROM edge_events WHERE instance_id = $1 ORDER BY occurred_at DESC LIMIT 100`,
      [id],
    );
    return { events: res.rows };
  });

  // ---- Sensor rules (D67) ----------------------------------------------
  app.get('/api/sensor-rules', async () => ({ rules: await listSensorRules(ctx.pool) }));

  app.post('/api/sensor-rules', async (request, reply) => {
    const parsed = z.object({
      name: z.string().trim().min(1).max(128),
      scope: z.record(z.string(), z.unknown()).optional(),
      conditions: z.record(z.string(), z.unknown()),
      durationSec: z.number().int().nonnegative().optional(),
      silenceSec: z.number().int().nonnegative().optional(),
      severity: z.string().optional(),
      actionSpec: z.record(z.string(), z.unknown()).optional(),
    }).safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({ error: 'INVALID_INPUT', issues: parsed.error.issues });
    const rule = await createSensorRule(ctx.pool, {
      name: parsed.data.name,
      conditions: parsed.data.conditions,
      ...(parsed.data.scope !== undefined ? { scope: parsed.data.scope } : {}),
      ...(parsed.data.durationSec !== undefined ? { durationSec: parsed.data.durationSec } : {}),
      ...(parsed.data.silenceSec !== undefined ? { silenceSec: parsed.data.silenceSec } : {}),
      ...(parsed.data.severity !== undefined ? { severity: parsed.data.severity } : {}),
      ...(parsed.data.actionSpec !== undefined ? { actionSpec: parsed.data.actionSpec } : {}),
    });
    return reply.code(201).send({ rule });
  });

  app.post('/api/sensor-rules/:id/enable', async (request, reply) => {
    const { id } = request.params as { id: string };
    const upd = await ctx.pool.query(`UPDATE sensor_rules SET enabled = TRUE, updated_at = NOW() WHERE rule_id = $1 RETURNING *`, [id]);
    if (!upd.rows[0]) return reply.code(404).send({ error: 'RULE_NOT_FOUND' });
    return { rule: upd.rows[0] };
  });

  app.post('/api/sensor-rules/:id/disable', async (request, reply) => {
    const { id } = request.params as { id: string };
    const upd = await ctx.pool.query(`UPDATE sensor_rules SET enabled = FALSE, updated_at = NOW() WHERE rule_id = $1 RETURNING *`, [id]);
    if (!upd.rows[0]) return reply.code(404).send({ error: 'RULE_NOT_FOUND' });
    return { rule: upd.rows[0] };
  });

  // ---- Channels (D69) & Handoffs (D70) ---------------------------------
  app.get('/api/channels', async () => {
    const res = await ctx.pool.query<Record<string, unknown>>(
      `SELECT * FROM notify_channels ORDER BY priority ASC, created_at DESC`,
    );
    return { channels: res.rows };
  });

  app.post('/api/channels', async (request, reply) => {
    const parsed = z.object({
      kind: z.string().trim().min(1).max(32),
      aliasRef: z.string().optional(),
      ownerBinding: z.string().optional(),
      quiet: z.record(z.string(), z.unknown()).optional(),
      priority: z.number().int().optional(),
    }).safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({ error: 'INVALID_INPUT', issues: parsed.error.issues });
    const ins = await ctx.pool.query<Record<string, unknown>>(
      `INSERT INTO notify_channels (kind, alias_ref, owner_binding, quiet, priority)
       VALUES ($1, $2, $3, $4::jsonb, $5) RETURNING *`,
      [
        parsed.data.kind,
        parsed.data.aliasRef ?? null,
        parsed.data.ownerBinding ?? null,
        JSON.stringify(parsed.data.quiet ?? {}),
        parsed.data.priority ?? 10,
      ],
    );
    return reply.code(201).send({ channel: ins.rows[0] });
  });

  app.get('/api/channels/:id/deliveries', async (request) => {
    const { id } = request.params as { id: string };
    const res = await ctx.pool.query<Record<string, unknown>>(
      `SELECT * FROM delivery_outbox WHERE channel_ref = $1 ORDER BY updated_at DESC LIMIT 100`,
      [id],
    );
    return { deliveries: res.rows };
  });

  app.get('/api/handoffs', async () => {
    const res = await ctx.pool.query<Record<string, unknown>>(
      `SELECT * FROM screen_handoffs ORDER BY requested_at DESC LIMIT 100`,
    );
    return { handoffs: res.rows };
  });

  for (const [act, nextState] of [
    ['accept', 'ACTIVE'],
    ['decline', 'DECLINED'],
    ['report-done', 'COMPLETED'],
    ['return', 'RETURNED'],
    ['stop', 'CANCELLED'],
  ] as const) {
    app.post(`/api/handoffs/:id/${act}`, async (request, reply) => {
      const { id } = request.params as { id: string };
      const upd = await ctx.pool.query<Record<string, unknown>>(
        `UPDATE screen_handoffs
            SET state = $2::varchar,
                frame_rev = frame_rev + 1,
                ended_at = CASE WHEN $2::text IN ('DECLINED','COMPLETED','RETURNED','CANCELLED') THEN NOW() ELSE ended_at END
          WHERE handoff_id = $1 RETURNING *`,
        [id, nextState],
      );
      if (!upd.rows[0]) return reply.code(404).send({ error: 'HANDOFF_NOT_FOUND' });
      return { handoff: upd.rows[0] };
    });
  }

  // ---- Change plans (D71/D72) ------------------------------------------
  app.get('/api/changes', async () => {
    const res = await ctx.pool.query<Record<string, unknown>>(
      `SELECT * FROM change_plans ORDER BY created_at DESC LIMIT 100`,
    );
    return { changes: res.rows };
  });

  app.post('/api/changes/preview', async (request, reply) => {
    const parsed = z.object({
      baseRev: z.number().int().positive().default(1),
      diff: z.record(z.string(), z.unknown()).default({}),
      nodeIds: z.array(z.string().min(1)).min(1),
    }).safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({ error: 'INVALID_INPUT', issues: parsed.error.issues });
    const result = await previewChangePlan(ctx.pool, {
      actorRef: request.townUser?.username ?? 'OWNER',
      baseRev: parsed.data.baseRev,
      diff: parsed.data.diff,
      nodeIds: parsed.data.nodeIds,
    });
    return reply.code(201).send(result);
  });

  app.post('/api/changes/:id/apply', async (request, reply) => {
    const { id } = request.params as { id: string };
    const parsed = z.object({
      previewDigest: z.string().min(8),
      currentGraphRev: z.number().int().positive().optional(),
      failOnNodeId: z.string().optional(),
    }).safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({ error: 'INVALID_INPUT', issues: parsed.error.issues });
    try {
      return await applyChangePlan(ctx.pool, id, {
        previewDigest: parsed.data.previewDigest,
        ...(parsed.data.currentGraphRev !== undefined ? { currentGraphRev: parsed.data.currentGraphRev } : {}),
        ...(parsed.data.failOnNodeId !== undefined ? { failOnNodeId: parsed.data.failOnNodeId } : {}),
      });
    } catch (err) {
      return handleErr(reply, err);
    }
  });

  app.post('/api/changes/:id/rollback', async (request, reply) => {
    const { id } = request.params as { id: string };
    try {
      return await rollbackChangePlan(ctx.pool, id);
    } catch (err) {
      return handleErr(reply, err);
    }
  });

  // ---- Incidents (D73) -------------------------------------------------
  app.get('/api/incidents', async (request) => {
    const q = request.query as { status?: string };
    const params: unknown[] = [];
    const where = q.status ? ((params.push(q.status), `WHERE status = $1`)) : '';
    const res = await ctx.pool.query<Record<string, unknown>>(
      `SELECT * FROM incidents ${where} ORDER BY updated_at DESC LIMIT 100`,
      params,
    );
    return { incidents: res.rows };
  });

  app.post('/api/incidents', async (request, reply) => {
    const parsed = z.object({
      fingerprint: z.string().trim().min(1).max(256).optional(),
      severity: z.string().optional(),
      ownerRef: z.string().optional(),
      resourceRefs: z.array(z.unknown()).optional(),
      evidenceItem: z.record(z.string(), z.unknown()).optional(),
      dueAt: z.string().optional(),
      deadline: z.string().optional(),
      impact: z.string().optional(),
    }).safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({ error: 'INVALID_INPUT', issues: parsed.error.issues });
    const fingerprint =
      parsed.data.fingerprint ??
      `console:${parsed.data.impact ?? parsed.data.ownerRef ?? 'incident'}:${Date.now().toString(36)}`;
    const dueRaw = parsed.data.dueAt ?? parsed.data.deadline;
    const dueDate = dueRaw ? new Date(dueRaw) : null;
    const evidenceItem =
      parsed.data.evidenceItem ??
      (parsed.data.impact ? { impact: parsed.data.impact, source: 'console' } : undefined);
    const incident = await openOrBumpIncident(ctx.pool, {
      fingerprint,
      ...(parsed.data.severity !== undefined ? { severity: parsed.data.severity } : {}),
      ...(parsed.data.ownerRef !== undefined ? { ownerRef: parsed.data.ownerRef } : {}),
      ...(parsed.data.resourceRefs !== undefined ? { resourceRefs: parsed.data.resourceRefs } : {}),
      ...(evidenceItem !== undefined ? { evidenceItem } : {}),
      ...(dueDate && Number.isFinite(dueDate.getTime()) ? { dueAt: dueDate } : {}),
    });
    return reply.code(201).send({ incident });
  });

  for (const act of ['claim', 'mute-until', 'unmute', 'resolve', 'reopen', 'escalate'] as const) {
    app.post(`/api/incidents/:id/${act}`, async (request, reply) => {
      const { id } = request.params as { id: string };
      const body = (request.body ?? {}) as { ownerRef?: string; mutedUntil?: string; validTo?: string };
      const untilRaw = body.mutedUntil ?? body.validTo;
      try {
        return {
          incident: await transitionIncident(ctx.pool, id, act, {
            ...(body.ownerRef ? { ownerRef: body.ownerRef } : {}),
            ...(untilRaw && Number.isFinite(new Date(untilRaw).getTime()) ? { mutedUntil: new Date(untilRaw) } : {}),
          }),
        };
      } catch (err) {
        return handleErr(reply, err);
      }
    });
  }

  // ---- Telemetry sub-resources (§16.2 /telemetry) & aliases ------------
  app.get('/api/telemetry/costs', async () => {
    const res = await ctx.pool.query<Record<string, unknown>>(
      `SELECT ledger_date, currency, COUNT(*)::int AS requests,
              COALESCE(SUM(actual), 0)::bigint AS tokens,
              COALESCE(SUM(cost), 0)::text AS cost
         FROM model_requests GROUP BY ledger_date, currency ORDER BY ledger_date DESC LIMIT 30`,
    );
    return { costs: res.rows };
  });

  app.get('/api/telemetry/resources', async () => {
    const res = await ctx.pool.query<Record<string, unknown>>(
      `SELECT sample_id, source_ref, metric, bucket_at, period_sec, value, unit, labels, quality
         FROM monitor_samples ORDER BY bucket_at DESC LIMIT 100`,
    );
    return { resources: res.rows };
  });

  app.get('/api/telemetry/outcomes', async () => {
    const res = await ctx.pool.query<Record<string, unknown>>(
      `SELECT status, COUNT(*)::int AS count FROM tasks GROUP BY status`,
    );
    return { outcomes: res.rows };
  });

  app.get('/api/telemetry/queue', async () => {
    const res = await ctx.pool.query<Record<string, unknown>>(
      `SELECT status, COUNT(*)::int AS count FROM event_queue GROUP BY status`,
    );
    return { queue: res.rows };
  });

  app.get('/api/telemetry/definitions', async () => ({
    definitions: [
      { metric: 'activations', unit: 'count' },
      { metric: 'costs', unit: 'currency' },
      { metric: 'outcomes', unit: 'count' },
      { metric: 'queue', unit: 'count' },
    ],
  }));

  app.get('/api/war-rooms', async () => {
    const res = await ctx.pool.query<Record<string, unknown>>(
      `SELECT * FROM war_room_sessions ORDER BY created_at DESC LIMIT 100`,
    );
    return { warRooms: res.rows };
  });

  app.get('/api/horizons', async () => {
    const res = await ctx.pool.query<Record<string, unknown>>(
      `SELECT * FROM strategic_horizons ORDER BY updated_at DESC LIMIT 200`,
    );
    return { horizons: res.rows };
  });

  app.get('/api/prompts', async () => {
    const res = await ctx.pool.query<Record<string, unknown>>(
      `SELECT template_key, display_name, version_num AS version, last_updated_by, updated_at FROM prompt_templates ORDER BY template_key`,
    );
    return { prompts: res.rows };
  });

  app.get('/api/agents/:id/timeline', async (request) => {
    const { id } = request.params as { id: string };
    const res = await ctx.pool.query<Record<string, unknown>>(
      `SELECT log_id, wakeup_source, status, summary_text, tokens_used, created_at
         FROM agent_activation_logs WHERE agent_id = $1 ORDER BY created_at DESC LIMIT 100`,
      [id],
    );
    return { timeline: res.rows };
  });

  app.get('/api/schedules/:id/runs', async (request) => {
    const { id } = request.params as { id: string };
    const res = await ctx.pool.query<Record<string, unknown>>(
      `SELECT * FROM schedule_runs WHERE schedule_id = $1 ORDER BY planned_at DESC LIMIT 100`,
      [id],
    );
    return { runs: res.rows };
  });

  app.post('/api/schedules/:id/preview', async (request, reply) => {
    const { id } = request.params as { id: string };
    const sRes = await ctx.pool.query<{ next_run_at: Date | null; cron_expr: string | null }>(
      `SELECT next_run_at, cron_expr FROM agent_schedules WHERE schedule_id = $1`,
      [id],
    );
    const s = sRes.rows[0];
    if (!s) return reply.code(404).send({ error: 'SCHEDULE_NOT_FOUND' });
    const base = s.next_run_at ?? new Date();
    const nextFive = Array.from({ length: 5 }, (_, i) => new Date(base.getTime() + i * 3_600_000).toISOString());
    return { scheduleId: id, cronExpr: s.cron_expr, nextFive };
  });
}
