import { nextCronRunAfter } from '@ai-town/kernel-core';
import type { FastifyInstance } from 'fastify';
import type { TownServerContext } from '../context.js';
import { DecisionError, checkAndOpen } from '../services/decision-service.js';
import { recheckCapabilityReadiness, trialZoneRelease } from '../services/release-readiness-service.js';
import { executeTaskV72Action, exportZonePackageManifest, previewScheduleSpec } from '../services/v72-work-actions-service.js';

function asObj(v: unknown): Record<string, unknown> {
  return v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
}

export function registerV72TasksSchedulesZonesRoutes(app: FastifyInstance, ctx: TownServerContext): void {
  // ---- Tasks PATCH & workflow actions ----------------------------------
  app.patch('/api/tasks/:id', async (request, reply) => {
    const { id } = request.params as { id: string };
    const body = asObj(request.body);
    const res = await ctx.pool.query<Record<string, unknown>>(
      `UPDATE tasks
          SET title = COALESCE($2::varchar, title),
              block_reason = COALESCE($3::text, block_reason),
              version = version + 1
        WHERE task_id = $1::uuid RETURNING *`,
      [id, typeof body['title'] === 'string' ? body['title'] : null, typeof body['blockReason'] === 'string' ? body['blockReason'] : null],
    );
    if (!res.rows[0]) return reply.code(404).send({ error: 'NOT_FOUND' });
    return { task: res.rows[0] };
  });

  for (const act of ['assign', 'reassign', 'pause', 'resume', 'cancel', 'retry', 'reconcile', 'review'] as const) {
    app.post(`/api/tasks/:id/${act}`, async (request, reply) => {
      const { id } = request.params as { id: string };
      const outcome = await executeTaskV72Action(ctx.pool, id, act, asObj(request.body), request.townUser?.username ?? 'OWNER');
      return reply.code(outcome.statusCode).send(outcome.payload);
    });
  }

  // ---- Approvals GET & actions -----------------------------------------
  app.get('/api/approvals/:id', async (request, reply) => {
    const { id } = request.params as { id: string };
    const res = await ctx.pool.query<Record<string, unknown>>(`SELECT * FROM approval_requests WHERE approval_id = $1::uuid`, [id]);
    if (!res.rows[0]) return reply.code(404).send({ error: 'NOT_FOUND' });
    return { approval: res.rows[0] };
  });

  app.post('/api/approvals/:id/withdraw', async (request, reply) => {
    const { id } = request.params as { id: string };
    const res = await ctx.pool.query<Record<string, unknown>>(
      `UPDATE approval_requests SET status = 'WITHDRAWN', version = version + 1 WHERE approval_id = $1::uuid RETURNING *`,
      [id],
    );
    if (!res.rows[0]) return reply.code(404).send({ error: 'NOT_FOUND' });
    return { approval: res.rows[0] };
  });

  app.post('/api/approvals/:id/remind-later', async (request, reply) => {
    const { id } = request.params as { id: string };
    const body = asObj(request.body);
    const runAt = typeof body['runAt'] === 'string' ? new Date(body['runAt']).toISOString() : new Date(Date.now() + 3_600_000).toISOString();
    const res = await ctx.pool.query<Record<string, unknown>>(
      `UPDATE approval_requests SET expires_at = GREATEST(expires_at, $2::timestamptz), version = version + 1
        WHERE approval_id = $1::uuid RETURNING *`,
      [id, runAt],
    );
    if (!res.rows[0]) return reply.code(404).send({ error: 'NOT_FOUND' });
    return { approval: res.rows[0], remindedUntil: runAt };
  });

  app.post('/api/approvals/:id/request-info', async (request, reply) => {
    const { id } = request.params as { id: string };
    const body = asObj(request.body);
    const res = await ctx.pool.query<Record<string, unknown>>(
      `UPDATE approval_requests SET decision_note = COALESCE($2::text, decision_note), version = version + 1
        WHERE approval_id = $1::uuid RETURNING *`,
      [id, typeof body['note'] === 'string' ? body['note'] : 'owner requested more info'],
    );
    if (!res.rows[0]) return reply.code(404).send({ error: 'NOT_FOUND' });
    return { approval: res.rows[0] };
  });

  // ---- Schedules GET & real chrono-engine actions ----------------------
  app.get('/api/schedules/:id', async (request, reply) => {
    const { id } = request.params as { id: string };
    const res = await ctx.pool.query<Record<string, unknown>>(`SELECT * FROM agent_schedules WHERE schedule_id = $1::uuid`, [id]);
    if (!res.rows[0]) return reply.code(404).send({ error: 'NOT_FOUND' });
    return { schedule: res.rows[0] };
  });

  app.post('/api/schedules/preview', async (request, reply) => {
    const body = asObj(request.body);
    const tz = String(body['timezone'] ?? (await ctx.configStore.getValue('global.owner_timezone').catch(() => 'Asia/Shanghai')) ?? 'Asia/Shanghai');
    const expr = String(body['expression'] ?? body['cronExpr'] ?? '0 * * * *');
    const mode = String(body['mode'] ?? 'CRON');
    const result = previewScheduleSpec(expr, tz, mode, body['runAt']);
    if (!result.ok) return reply.code(result.statusCode).send({ error: result.error, message: result.message });
    return { spec: body, timezone: tz, nextRuns: result.nextRuns, minIntervalMinutes: result.minIntervalMinutes };
  });

  app.post('/api/schedules/:id/simulate', async (request, reply) => {
    const { id } = request.params as { id: string };
    const res = await ctx.pool.query<Record<string, unknown>>(`SELECT * FROM agent_schedules WHERE schedule_id = $1::uuid`, [id]);
    const s = res.rows[0];
    if (!s) return reply.code(404).send({ error: 'NOT_FOUND' });
    const tz = String(s['timezone'] ?? 'Asia/Shanghai');
    const runs = s['cron_expr'] ? previewScheduleSpec(String(s['cron_expr']), tz, 'CRON') : { ok: true as const, nextRuns: [String(s['next_run_at'])], minIntervalMinutes: null };
    return { simulated: true, dryRun: true, schedule: s, nextRuns: runs.ok ? runs.nextRuns : [] };
  });

  app.post('/api/schedules/:id/clone', async (request, reply) => {
    const { id } = request.params as { id: string };
    const src = await ctx.pool.query<Record<string, unknown>>(`SELECT * FROM agent_schedules WHERE schedule_id = $1::uuid`, [id]);
    const s = src.rows[0];
    if (!s) return reply.code(404).send({ error: 'NOT_FOUND' });
    const tz = String(s['timezone'] ?? 'Asia/Shanghai');
    const nextRunAt = s['cron_expr']
      ? nextCronRunAfter(String(s['cron_expr']), tz, new Date())
      : new Date(Date.now() + Math.max(300, Number(s['base_interval_sec'] ?? 1800)) * 1000);
    const ins = await ctx.pool.query<Record<string, unknown>>(
      `INSERT INTO agent_schedules (schedule_kind, creator_agent_id, target_agent_id, zone_id, trigger_mode, cron_expr, base_interval_sec, wake_reason, per_run_token_budget, next_run_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10) RETURNING *`,
      [s['schedule_kind'], s['creator_agent_id'], s['target_agent_id'], s['zone_id'], s['trigger_mode'], s['cron_expr'], s['base_interval_sec'], `${String(s['wake_reason'])} (clone)`, s['per_run_token_budget'], nextRunAt],
    );
    return reply.code(201).send({ schedule: ins.rows[0] });
  });

  for (const act of ['pause', 'resume', 'skip-next'] as const) {
    app.post(`/api/schedules/:id/${act}`, async (request, reply) => {
      const { id } = request.params as { id: string };
      if (act === 'skip-next') {
        const curRes = await ctx.pool.query<Record<string, unknown>>(`SELECT * FROM agent_schedules WHERE schedule_id = $1::uuid`, [id]);
        const cur = curRes.rows[0];
        if (!cur) return reply.code(404).send({ error: 'NOT_FOUND' });
        const plannedAt = cur['next_run_at'] ? new Date(String(cur['next_run_at'])) : new Date();
        const tz = String(cur['timezone'] ?? 'Asia/Shanghai');
        const nextRunAt = cur['cron_expr']
          ? nextCronRunAfter(String(cur['cron_expr']), tz, new Date(plannedAt.getTime() + 1000))
          : new Date(plannedAt.getTime() + Math.max(300, Number(cur['base_interval_sec'] ?? 1800)) * 1000);
        const upd = await ctx.pool.query<Record<string, unknown>>(
          `UPDATE agent_schedules SET next_run_at = $2, version = version + 1 WHERE schedule_id = $1::uuid RETURNING *`,
          [id, nextRunAt],
        );
        await ctx.pool.query(
          `INSERT INTO schedule_runs (schedule_id, schedule_rev, planned_at, status)
           VALUES ($1::uuid, $2, $3, 'SKIPPED')
           ON CONFLICT (schedule_id, planned_at) DO UPDATE SET status = 'SKIPPED'`,
          [id, Number(cur['version'] ?? 1), plannedAt],
        ).catch(() => undefined);
        return { schedule: upd.rows[0], action: act, skippedPlannedAt: plannedAt.toISOString() };
      }
      const res = await ctx.pool.query<Record<string, unknown>>(
        `UPDATE agent_schedules SET enabled = $2, version = version + 1 WHERE schedule_id = $1::uuid RETURNING *`,
        [id, act === 'resume'],
      );
      if (!res.rows[0]) return reply.code(404).send({ error: 'NOT_FOUND' });
      return { schedule: res.rows[0], action: act };
    });
  }

  // ---- Zones / Releases / Depot / Autonomy Single GETs & Actions --------
  app.get('/api/zones/:id', async (request, reply) => {
    const { id } = request.params as { id: string };
    const res = await ctx.pool.query<Record<string, unknown>>(`SELECT * FROM zones WHERE zone_id = $1`, [id]);
    if (!res.rows[0]) return reply.code(404).send({ error: 'NOT_FOUND' });
    return { zone: res.rows[0] };
  });

  app.post('/api/zones/:id/export', async (request, reply) => {
    const { id } = request.params as { id: string };
    const out = await exportZonePackageManifest(ctx.pool, ctx.dataDir, id);
    if (!out.found) return reply.code(404).send({ error: 'NOT_FOUND' });
    return out.payload;
  });

  app.get('/api/zones/:zoneId/releases/:id', async (request, reply) => {
    const { zoneId, id } = request.params as { zoneId: string; id: string };
    const res = await ctx.pool.query<Record<string, unknown>>(
      `SELECT * FROM zone_releases WHERE zone_id = $1 AND release_id = $2::uuid`,
      [zoneId, id],
    );
    if (!res.rows[0]) return reply.code(404).send({ error: 'NOT_FOUND' });
    return { release: res.rows[0] };
  });

  app.get('/api/depot/:id', async (request, reply) => {
    const { id } = request.params as { id: string };
    const res = await ctx.pool.query<Record<string, unknown>>(
      `SELECT d.* FROM depot_artifacts d
        WHERE d.artifact_uri = $1 OR d.sha256_hash = $1
           OR d.artifact_uri = (
             SELECT l.artifact_uri FROM artifact_links l WHERE l.link_id::text = $1 LIMIT 1
           )
        LIMIT 1`,
      [id],
    );
    if (!res.rows[0]) return reply.code(404).send({ error: 'NOT_FOUND' });
    return { artifact: res.rows[0] };
  });

  app.post('/api/decision-items/:id/check-and-open', async (request, reply) => {
    const { id } = request.params as { id: string };
    const body = asObj(request.body);
    const ttlRaw = body['ttlMinutes'];
    try {
      const result = await checkAndOpen(
        ctx.pool,
        id,
        typeof ttlRaw === 'number' && Number.isFinite(ttlRaw) ? { ttlMinutes: ttlRaw } : {},
      );
      if (!result.ok) {
        return reply.code(409).send({ error: result.code, message: result.message, decision: result.decision });
      }
      ctx.wsHub.publishVisual('DECISION_APPROVAL_OPENED', { decisionId: id, approvalId: result.approvalId });
      return reply.code(201).send(result);
    } catch (err) {
      if (err instanceof DecisionError) {
        return reply.code(err.status).send({ error: err.code, message: err.message });
      }
      throw err;
    }
  });

  app.get('/api/capability-readiness/:id', async (request, reply) => {
    const { id } = request.params as { id: string };
    const res = await ctx.pool.query<Record<string, unknown>>(`SELECT * FROM capability_readiness WHERE readiness_id = $1::uuid`, [id]);
    if (!res.rows[0]) return reply.code(404).send({ error: 'NOT_FOUND' });
    return { readiness: res.rows[0] };
  });

  app.post('/api/capability-readiness/:id/recheck', async (request, reply) => {
    const { id } = request.params as { id: string };
    const cur = await ctx.pool.query<{ release_id: string; capability: string }>(
      `SELECT release_id, capability FROM capability_readiness WHERE readiness_id = $1::uuid`,
      [id],
    );
    if (!cur.rows[0]) return reply.code(404).send({ error: 'NOT_FOUND' });
    const body = asObj(request.body);
    const rd = await recheckCapabilityReadiness(ctx.pool, {
      releaseId: cur.rows[0].release_id,
      capability: cur.rows[0].capability,
      ...(typeof body['supervisorRef'] === 'string' ? { supervisorRef: body['supervisorRef'] } : {}),
      ...(Array.isArray(body['subscriptionReceipts']) ? { subscriptionReceipts: body['subscriptionReceipts'] } : {}),
      ...(typeof body['trialRef'] === 'string' ? { trialRef: body['trialRef'] } : {}),
    });
    return { readiness: rd };
  });

  app.post('/api/capability-readiness/:id/trial', async (request, reply) => {
    const { id } = request.params as { id: string };
    const cur = await ctx.pool.query<{ release_id: string; capability: string }>(
      `SELECT release_id, capability FROM capability_readiness WHERE readiness_id = $1::uuid`,
      [id],
    );
    if (!cur.rows[0]) return reply.code(404).send({ error: 'NOT_FOUND' });
    const body = asObj(request.body);
    return trialZoneRelease(ctx.pool, cur.rows[0].release_id, {
      passed: body['passed'] !== false,
      trialRef: String(body['trialRef'] ?? `trial-${Date.now()}`),
      capability: cur.rows[0].capability,
    });
  });

  app.get('/api/input-snapshots/:id', async (request, reply) => {
    const { id } = request.params as { id: string };
    const res = await ctx.pool.query<Record<string, unknown>>(`SELECT * FROM input_snapshots WHERE snapshot_id = $1::uuid`, [id]);
    if (!res.rows[0]) return reply.code(404).send({ error: 'NOT_FOUND' });
    return { snapshot: res.rows[0] };
  });

  app.get('/api/handover-receipts/:id', async (request, reply) => {
    const { id } = request.params as { id: string };
    const res = await ctx.pool.query<Record<string, unknown>>(`SELECT * FROM handover_receipts WHERE handover_id = $1::uuid`, [id]);
    if (!res.rows[0]) return reply.code(404).send({ error: 'NOT_FOUND' });
    return { receipt: res.rows[0] };
  });

  app.get('/api/expected-runs/:id', async (request, reply) => {
    const { id } = request.params as { id: string };
    const res = await ctx.pool.query<Record<string, unknown>>(`SELECT * FROM expected_runs WHERE expected_id = $1::uuid`, [id]);
    if (!res.rows[0]) return reply.code(404).send({ error: 'NOT_FOUND' });
    return { expectedRun: res.rows[0] };
  });

  app.post('/api/expected-runs/:id/recheck', async (request, reply) => {
    const { id } = request.params as { id: string };
    const res = await ctx.pool.query<Record<string, unknown>>(`UPDATE expected_runs SET updated_at = NOW() WHERE expected_id = $1::uuid RETURNING *`, [id]);
    if (!res.rows[0]) return reply.code(404).send({ error: 'NOT_FOUND' });
    return { expectedRun: res.rows[0] };
  });

  app.post('/api/expected-runs/:id/recover-preview', async (request, reply) => {
    const { id } = request.params as { id: string };
    const res = await ctx.pool.query<Record<string, unknown>>(`SELECT * FROM expected_runs WHERE expected_id = $1::uuid`, [id]);
    if (!res.rows[0]) return reply.code(404).send({ error: 'NOT_FOUND' });
    return { expectedRun: res.rows[0], recoverable: res.rows[0]['status'] !== 'SKIPPED' };
  });

  app.get('/api/resource-conflicts/:id', async (request, reply) => {
    const { id } = request.params as { id: string };
    const res = await ctx.pool.query<Record<string, unknown>>(`SELECT * FROM resource_conflicts WHERE conflict_id = $1::uuid`, [id]);
    if (!res.rows[0]) return reply.code(404).send({ error: 'NOT_FOUND' });
    return { conflict: res.rows[0] };
  });
}
