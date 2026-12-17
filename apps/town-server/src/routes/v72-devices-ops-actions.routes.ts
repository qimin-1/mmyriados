import type { FastifyInstance } from 'fastify';
import type { TownServerContext } from '../context.js';
import { previewOrExecuteBackupRestore } from '../services/backup-chunk-service.js';
import { executeConciergeAction } from '../services/concierge-v72-service.js';
import { exchangeDevicePairingCode, issueDevicePairingCode, refreshOrReplaceDevice } from '../services/device-pairing-service.js';
import { recordRevisionHistory } from '../services/governance-service.js';
import { locateCommonCause } from '../services/nexus-traffic.js';
import { transitionIncident } from '../services/ops-v72-service.js';
import { createPrivacyAction } from '../services/replay-backup-service.js';
import { sweepExpiredLeases } from '../services/runtime-leases-service.js';
import { recoverStrandedTasks } from '../services/stranded-task-recovery.js';

function asObj(v: unknown): Record<string, unknown> {
  return v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
}

export function registerV72DevicesOpsRoutes(app: FastifyInstance, ctx: TownServerContext): void {
  // ---- Devices CRUD & real pairing/lifecycle actions --------------------
  app.get('/api/devices/:id', async (request, reply) => {
    const { id } = request.params as { id: string };
    const res = await ctx.pool.query<Record<string, unknown>>(
      `SELECT * FROM device_instances WHERE instance_id::text = $1 OR device_id = $1 LIMIT 1`,
      [id],
    );
    if (!res.rows[0]) return reply.code(404).send({ error: 'NOT_FOUND' });
    return { device: res.rows[0] };
  });

  app.patch('/api/devices/:id', async (request, reply) => {
    const { id } = request.params as { id: string };
    const body = asObj(request.body);
    const label = typeof body['label'] === 'string' ? body['label'] : typeof body['name'] === 'string' ? body['name'] : null;
    const groupName =
      typeof body['group_name'] === 'string'
        ? body['group_name']
        : typeof body['groupName'] === 'string'
          ? body['groupName']
          : typeof body['scope'] === 'string'
            ? body['scope']
            : null;
    const res = await ctx.pool.query<Record<string, unknown>>(
      `UPDATE device_instances
          SET label = COALESCE($2::text, label),
              group_name = COALESCE($3::text, group_name),
              updated_at = NOW()
        WHERE instance_id::text = $1 OR device_id = $1 RETURNING *`,
      [id, label, groupName],
    );
    if (!res.rows[0]) return reply.code(404).send({ error: 'NOT_FOUND' });
    return { device: res.rows[0] };
  });

  app.delete('/api/devices/:id', async (request, reply) => {
    const { id } = request.params as { id: string };
    const res = await ctx.pool.query<Record<string, unknown>>(
      `UPDATE device_instances SET state = 'REVOKED', revoked_at = NOW(), updated_at = NOW()
        WHERE instance_id::text = $1 OR device_id = $1 RETURNING *`,
      [id],
    );
    if (!res.rows[0]) return reply.code(404).send({ error: 'NOT_FOUND' });
    const devId = String(res.rows[0]['device_id']);
    await ctx.pool.query(`UPDATE edge_pairing_tokens SET status = 'REVOKED', client_secret_hash = NULL WHERE device_id = $1`, [devId]).catch(() => undefined);
    ctx.wsHub.disconnectDevice(devId);
    return { device: res.rows[0] };
  });

  app.post('/api/devices/pair', async (request, reply) => {
    const body = asObj(request.body);
    const deviceType = String(body['deviceType'] ?? 'ANDROID_PIXEL_APP');
    const rawScopes = body['requestedScopes'] ?? body['scope'];
    const requestedScopes = Array.isArray(rawScopes)
      ? rawScopes.map(String)
      : typeof rawScopes === 'string' && rawScopes.trim()
        ? rawScopes.split(/[\n,，]/).map((s) => s.trim()).filter(Boolean)
        : undefined;
    const issued = await issueDevicePairingCode(ctx.pool, {
      deviceType,
      requestedScopes,
    });
    return reply.code(201).send({ ok: true, ...issued });
  });

  app.post('/api/devices/confirm-pair', async (request, reply) => {
    const body = asObj(request.body);
    const pairId = String(body['pairId'] ?? body['deviceId'] ?? '').trim();
    if (!pairId) return reply.code(400).send({ error: 'PAIR_ID_REQUIRED' });
    const res = await ctx.pool.query<Record<string, unknown>>(
      `UPDATE device_instances SET allowed = COALESCE(allowed, '{}'::jsonb) || '{"confirmed":true}'::jsonb, state = 'ACTIVE', updated_at = NOW()
        WHERE instance_id::text = $1 OR device_id = $1 OR pairing_id::text = $1 RETURNING *`,
      [pairId],
    );
    if (!res.rows[0]) return reply.code(404).send({ error: 'PAIR_NOT_FOUND' });
    return { ok: true, confirmed: true, device: res.rows[0] };
  });

  app.post('/api/devices/exchange', async (request, reply) => {
    const body = asObj(request.body);
    const deviceId = String(body['deviceId'] ?? '').trim();
    const pairingCode = String(body['pairingCode'] ?? body['code'] ?? '').trim();
    const deviceType = String(body['deviceType'] ?? 'ANDROID_HANDSET');
    if (!deviceId || !pairingCode) return reply.code(400).send({ error: 'DEVICE_ID_AND_CODE_REQUIRED' });
    const exchanged = await exchangeDevicePairingCode(ctx.pool, {
      deviceId,
      deviceType,
      pairingCode,
      ...(typeof body['label'] === 'string' ? { label: body['label'] } : {}),
    });
    if (!exchanged.ok) return reply.code(exchanged.statusCode).send({ error: exchanged.error });
    return reply.code(201).send(exchanged);
  });

  for (const act of ['refresh', 'replace'] as const) {
    app.post(`/api/devices/:id/${act}`, async (request, reply) => {
      const { id } = request.params as { id: string };
      const outcome = await refreshOrReplaceDevice(ctx.pool, ctx.wsHub, id, act);
      if (!outcome.found) return reply.code(404).send({ error: 'NOT_FOUND' });
      return { action: act, ...outcome };
    });
  }

  // ---- Sensor rules CRUD & real preview/clone/rollback ------------------
  app.get('/api/sensor-rules/:id', async (request, reply) => {
    const { id } = request.params as { id: string };
    const res = await ctx.pool.query<Record<string, unknown>>(`SELECT * FROM sensor_rules WHERE rule_id = $1::uuid`, [id]);
    if (!res.rows[0]) return reply.code(404).send({ error: 'NOT_FOUND' });
    return { rule: res.rows[0] };
  });

  app.patch('/api/sensor-rules/:id', async (request, reply) => {
    const { id } = request.params as { id: string };
    const body = asObj(request.body);
    const toJson = (v: unknown) => (v === undefined ? null : JSON.stringify(v));
    const res = await ctx.pool.query<Record<string, unknown>>(
      `UPDATE sensor_rules
          SET name = COALESCE($2::text, name),
              scope = COALESCE($3::jsonb, scope),
              conditions = COALESCE($4::jsonb, conditions),
              duration_sec = COALESCE($5::int, duration_sec),
              silence_sec = COALESCE($6::int, silence_sec),
              recovery = COALESCE($7::jsonb, recovery),
              enabled = COALESCE($8::boolean, enabled),
              version = version + 1,
              updated_at = NOW()
        WHERE rule_id = $1::uuid RETURNING *`,
      [
        id,
        typeof body['name'] === 'string' ? body['name'] : null,
        body['scope'] !== undefined ? toJson(body['scope']) : null,
        body['conditions'] !== undefined ? toJson(body['conditions']) : null,
        body['durationSec'] != null && Number.isFinite(Number(body['durationSec'])) ? Math.trunc(Number(body['durationSec'])) : null,
        body['silenceSec'] != null && Number.isFinite(Number(body['silenceSec'])) ? Math.trunc(Number(body['silenceSec'])) : null,
        body['recovery'] !== undefined ? toJson(body['recovery']) : null,
        typeof body['enabled'] === 'boolean' ? body['enabled'] : null,
      ],
    );
    if (!res.rows[0]) return reply.code(404).send({ error: 'NOT_FOUND' });
    await recordRevisionHistory(ctx.pool, {
      objectRef: `sensor_rule:${id}`,
      rev: Number(res.rows[0]['version'] ?? 1),
      diff: body,
      snapshot: res.rows[0],
      actorRef: request.townUser?.username ?? 'OWNER',
      reason: 'sensor_rule_patch',
    }).catch(() => undefined);
    return { rule: res.rows[0] };
  });

  app.delete('/api/sensor-rules/:id', async (request, reply) => {
    const { id } = request.params as { id: string };
    const res = await ctx.pool.query<Record<string, unknown>>(`DELETE FROM sensor_rules WHERE rule_id = $1::uuid RETURNING rule_id`, [id]);
    if (!res.rows[0]) return reply.code(404).send({ error: 'NOT_FOUND' });
    return { deleted: true, ruleId: id };
  });

  app.post('/api/sensor-rules/:id/preview', async (request, reply) => {
    const { id } = request.params as { id: string };
    const ruleRes = await ctx.pool.query<Record<string, unknown>>(`SELECT * FROM sensor_rules WHERE rule_id = $1::uuid`, [id]);
    if (!ruleRes.rows[0]) return reply.code(404).send({ error: 'NOT_FOUND' });
    const recent = await ctx.pool.query<Record<string, unknown>>(
      `SELECT edge_event_id, instance_id, category, occurred_at, quality FROM edge_events ORDER BY occurred_at DESC LIMIT 20`,
    );
    return { rule: ruleRes.rows[0], recentEventsChecked: recent.rows.length, sampleEvents: recent.rows };
  });

  app.post('/api/sensor-rules/:id/clone', async (request, reply) => {
    const { id } = request.params as { id: string };
    const src = await ctx.pool.query<Record<string, unknown>>(`SELECT * FROM sensor_rules WHERE rule_id = $1::uuid`, [id]);
    const r = src.rows[0];
    if (!r) return reply.code(404).send({ error: 'NOT_FOUND' });
    const ins = await ctx.pool.query<Record<string, unknown>>(
      `INSERT INTO sensor_rules (name, scope, conditions, duration_sec, recovery, silence_sec, severity, action_spec, enabled)
       VALUES ($1, $2::jsonb, $3::jsonb, $4, $5::jsonb, $6, $7, $8::jsonb, FALSE) RETURNING *`,
      [`${String(r['name'])} (clone)`, JSON.stringify(r['scope']), JSON.stringify(r['conditions']), r['duration_sec'], JSON.stringify(r['recovery']), r['silence_sec'], r['severity'], JSON.stringify(r['action_spec'])],
    );
    return reply.code(201).send({ rule: ins.rows[0], action: 'clone' });
  });

  app.post('/api/sensor-rules/:id/rollback', async (request, reply) => {
    const { id } = request.params as { id: string };
    const rev = await ctx.pool.query<{ snapshot: Record<string, unknown> }>(
      `SELECT snapshot FROM revision_history WHERE object_ref = $1 ORDER BY rev DESC LIMIT 1 OFFSET 1`,
      [`sensor_rule:${id}`],
    );
    const prevName = typeof rev.rows[0]?.snapshot?.['name'] === 'string' ? rev.rows[0].snapshot['name'] : null;
    const res = await ctx.pool.query<Record<string, unknown>>(
      `UPDATE sensor_rules SET name = COALESCE($2::text, name), enabled = FALSE, version = version + 1, updated_at = NOW() WHERE rule_id = $1::uuid RETURNING *`,
      [id, prevName],
    );
    if (!res.rows[0]) return reply.code(404).send({ error: 'NOT_FOUND' });
    return { rule: res.rows[0], action: 'rollback', restoredFromHistory: Boolean(prevName) };
  });

  // ---- Concierge (life occurrences D76) actions -------------------------
  app.get('/api/concierge/:id', async (request, reply) => {
    const { id } = request.params as { id: string };
    const [itemRes, occRes] = await Promise.all([
      ctx.pool.query<Record<string, unknown>>(`SELECT * FROM life_concierge_items WHERE item_id = $1::uuid`, [id]),
      ctx.pool.query<Record<string, unknown>>(`SELECT * FROM life_occurrences WHERE item_id = $1::uuid ORDER BY planned_date DESC LIMIT 20`, [id]),
    ]);
    if (!itemRes.rows[0]) return reply.code(404).send({ error: 'NOT_FOUND' });
    return { item: itemRes.rows[0], occurrences: occRes.rows };
  });

  app.delete('/api/concierge/:id', async (request, reply) => {
    const { id } = request.params as { id: string };
    const outcome = await executeConciergeAction(ctx.pool, id, 'dismiss', {});
    return reply.code(outcome.statusCode).send(outcome.payload);
  });

  for (const act of ['merge', 'split', 'snooze', 'done', 'restore', 'stop-series', 'dismiss', 'delegate'] as const) {
    app.post(`/api/concierge/:id/${act}`, async (request, reply) => {
      const { id } = request.params as { id: string };
      const outcome = await executeConciergeAction(
        ctx.pool,
        id,
        act,
        asObj(request.body),
        {
          enqueueDispatch: async ({ taskId, agentId }) =>
            ctx.eventQueue.enqueueEvent(ctx.pool, {
              eventType: 'TASK_DISPATCH',
              targetAgentId: agentId,
              priority: 100,
              payload: { taskId, targetZoneId: 'zone.citadel' },
            }),
        },
      );
      return reply.code(outcome.statusCode).send(outcome.payload);
    });
  }

  // ---- Screen handoffs GET & actions -----------------------------------
  app.get('/api/handoffs/:id', async (request, reply) => {
    const { id } = request.params as { id: string };
    const res = await ctx.pool.query<Record<string, unknown>>(`SELECT * FROM screen_handoffs WHERE handoff_id = $1::uuid`, [id]);
    if (!res.rows[0]) return reply.code(404).send({ error: 'NOT_FOUND' });
    return { handoff: res.rows[0] };
  });

  for (const act of ['reschedule', 'change-device', 'refresh'] as const) {
    app.post(`/api/handoffs/:id/${act}`, async (request, reply) => {
      const { id } = request.params as { id: string };
      const body = asObj(request.body);
      if (act === 'change-device') {
        const deviceId = String(body['deviceId'] ?? body['instanceId'] ?? '').trim();
        if (!deviceId) return reply.code(400).send({ error: 'DEVICE_ID_REQUIRED' });
        const dev = await ctx.pool.query<{ instance_id: string }>(`SELECT instance_id FROM device_instances WHERE instance_id::text = $1 OR device_id = $1 LIMIT 1`, [deviceId]);
        if (!dev.rows[0]) return reply.code(404).send({ error: 'TARGET_DEVICE_NOT_FOUND' });
        const upd = await ctx.pool.query<Record<string, unknown>>(
          `UPDATE screen_handoffs SET instance_id = $2::uuid, frame_rev = frame_rev + 1 WHERE handoff_id = $1::uuid RETURNING *`,
          [id, dev.rows[0].instance_id],
        );
        if (!upd.rows[0]) return reply.code(404).send({ error: 'NOT_FOUND' });
        return { handoff: upd.rows[0], action: act };
      }
      const nextExp = act === 'reschedule' && typeof body['runAt'] === 'string' ? new Date(body['runAt']).toISOString() : new Date(Date.now() + 300_000).toISOString();
      const res = await ctx.pool.query<Record<string, unknown>>(
        `UPDATE screen_handoffs SET frame_rev = frame_rev + 1, expires_at = $2::timestamptz WHERE handoff_id = $1::uuid RETURNING *`,
        [id, nextExp],
      );
      if (!res.rows[0]) return reply.code(404).send({ error: 'NOT_FOUND' });
      return { handoff: res.rows[0], action: act };
    });
  }

  // ---- Channels & Deliveries -------------------------------------------
  app.get('/api/channels/:id', async (request, reply) => {
    const { id } = request.params as { id: string };
    const res = await ctx.pool.query<Record<string, unknown>>(`SELECT * FROM notify_channels WHERE channel_id = $1::uuid`, [id]);
    if (!res.rows[0]) return reply.code(404).send({ error: 'NOT_FOUND' });
    return { channel: res.rows[0] };
  });

  app.patch('/api/channels/:id', async (request, reply) => {
    const { id } = request.params as { id: string };
    const body = asObj(request.body);
    const res = await ctx.pool.query<Record<string, unknown>>(
      `UPDATE notify_channels
          SET kind = COALESCE($2::text, kind),
              alias_ref = COALESCE($3::text, alias_ref),
              owner_binding = COALESCE($4::text, owner_binding),
              quiet = COALESCE($5::jsonb, quiet),
              priority = COALESCE($6::int, priority),
              updated_at = NOW()
        WHERE channel_id = $1::uuid RETURNING *`,
      [
        id,
        typeof body['kind'] === 'string' ? body['kind'] : null,
        typeof body['aliasRef'] === 'string' ? body['aliasRef'] : null,
        typeof body['ownerBinding'] === 'string' ? body['ownerBinding'] : null,
        body['quiet'] && typeof body['quiet'] === 'object' ? JSON.stringify(body['quiet']) : null,
        typeof body['priority'] === 'number' ? body['priority'] : null,
      ],
    );
    if (!res.rows[0]) return reply.code(404).send({ error: 'NOT_FOUND' });
    return { channel: res.rows[0] };
  });

  app.delete('/api/channels/:id', async (request, reply) => {
    const { id } = request.params as { id: string };
    const res = await ctx.pool.query<Record<string, unknown>>(`DELETE FROM notify_channels WHERE channel_id = $1::uuid RETURNING channel_id`, [id]);
    if (!res.rows[0]) return reply.code(404).send({ error: 'NOT_FOUND' });
    return { deleted: true, channelId: id };
  });

  for (const act of ['bind-owner', 'test', 'disable', 'enable'] as const) {
    app.post(`/api/channels/:id/${act}`, async (request, reply) => {
      const { id } = request.params as { id: string };
      const body = asObj(request.body);
      if (act === 'bind-owner') {
        const ref = String(body['confirmationRef'] ?? body['ownerBinding'] ?? request.townUser?.username ?? 'OWNER');
        const upd = await ctx.pool.query<Record<string, unknown>>(
          `UPDATE notify_channels SET owner_binding = $2, updated_at = NOW() WHERE channel_id = $1::uuid RETURNING *`,
          [id, ref],
        );
        if (!upd.rows[0]) return reply.code(404).send({ error: 'NOT_FOUND' });
        return { channel: upd.rows[0], action: act };
      }
      if (act === 'test') {
        const chRes = await ctx.pool.query<Record<string, unknown>>(`SELECT * FROM notify_channels WHERE channel_id = $1::uuid`, [id]);
        const ch = chRes.rows[0];
        if (!ch) return reply.code(404).send({ error: 'NOT_FOUND' });
        const aliasRef = String(ch['alias_ref'] ?? '');
        const hasSecret = Boolean(aliasRef && ctx.vaultCipher.readAll()[aliasRef]);
        const testOutcome = { ok: Boolean(ch['enabled']) && hasSecret, testedAt: new Date().toISOString(), hasSecret };
        const upd = await ctx.pool.query<Record<string, unknown>>(
          `UPDATE notify_channels SET last_test = $2::jsonb, updated_at = NOW() WHERE channel_id = $1::uuid RETURNING *`,
          [id, JSON.stringify(testOutcome)],
        );
        return { channel: upd.rows[0], action: act, ...testOutcome };
      }
      const res = await ctx.pool.query<Record<string, unknown>>(
        `UPDATE notify_channels SET enabled = $2, updated_at = NOW() WHERE channel_id = $1::uuid RETURNING *`,
        [id, act === 'enable'],
      );
      if (!res.rows[0]) return reply.code(404).send({ error: 'NOT_FOUND' });
      return { channel: res.rows[0], action: act };
    });
  }

  app.get('/api/deliveries/:id', async (request, reply) => {
    const { id } = request.params as { id: string };
    const res = await ctx.pool.query<Record<string, unknown>>(`SELECT * FROM delivery_outbox WHERE delivery_id = $1::uuid`, [id]);
    if (!res.rows[0]) return reply.code(404).send({ error: 'NOT_FOUND' });
    return { delivery: res.rows[0] };
  });

  // ---- Incidents, Telemetry Export, Backups, RestoreCases, Privacy, Preferences ---
  app.get('/api/incidents/:id', async (request, reply) => {
    const { id } = request.params as { id: string };
    const res = await ctx.pool.query<Record<string, unknown>>(`SELECT * FROM incidents WHERE incident_id = $1::uuid`, [id]);
    if (!res.rows[0]) return reply.code(404).send({ error: 'NOT_FOUND' });
    return { incident: res.rows[0] };
  });

  app.patch('/api/incidents/:id', async (request, reply) => {
    const { id } = request.params as { id: string };
    const body = asObj(request.body);
    const owner =
      typeof body['ownerRef'] === 'string'
        ? body['ownerRef']
        : typeof body['ownerAgentId'] === 'string'
          ? body['ownerAgentId']
          : null;
    const dueRaw = typeof body['dueAt'] === 'string' ? body['dueAt'] : typeof body['deadline'] === 'string' ? body['deadline'] : null;
    const dueDate = dueRaw && Number.isFinite(new Date(dueRaw).getTime()) ? new Date(dueRaw).toISOString() : null;
    const impact = typeof body['impact'] === 'string' && body['impact'].trim() ? body['impact'].trim() : null;
    const evidence = impact ? JSON.stringify([{ impact, source: 'console' }]) : null;
    const res = await ctx.pool.query<Record<string, unknown>>(
      `UPDATE incidents
          SET owner_ref = COALESCE($2::text, owner_ref),
              due_at = COALESCE($3::timestamptz, due_at),
              evidence = CASE WHEN $4::jsonb IS NULL THEN evidence ELSE evidence || $4::jsonb END,
              updated_at = NOW()
        WHERE incident_id = $1::uuid RETURNING *`,
      [id, owner, dueDate, evidence],
    );
    if (!res.rows[0]) return reply.code(404).send({ error: 'NOT_FOUND' });
    return { incident: res.rows[0] };
  });

  for (const act of ['check-source', 'merge', 'retest', 'heal'] as const) {
    app.post(`/api/incidents/:id/${act}`, async (request, reply) => {
      const { id } = request.params as { id: string };
      const body = asObj(request.body);
      const cur = await ctx.pool.query<Record<string, unknown>>(`SELECT * FROM incidents WHERE incident_id = $1::uuid`, [id]);
      if (!cur.rows[0]) return reply.code(404).send({ error: 'NOT_FOUND' });
      if (act === 'check-source') {
        const refs = Array.isArray(cur.rows[0]['resource_refs']) ? (cur.rows[0]['resource_refs'] as unknown[]).map(String) : [];
        const diagnosis = await locateCommonCause({ pool: ctx.pool, nexus: ctx.nexus, wsHub: ctx.wsHub }, refs).catch(() => ({ commonCauses: [], counterExamples: [] }));
        return { incident: cur.rows[0], action: act, diagnosis };
      }
      if (act === 'merge') {
        const targetRef = String(body['targetRef'] ?? '');
        const upd = await ctx.pool.query<Record<string, unknown>>(
          `UPDATE incidents SET status = 'RESOLVED', followup_ref = $2, resolved_at = NOW(), updated_at = NOW() WHERE incident_id = $1::uuid RETURNING *`,
          [id, targetRef || null],
        );
        return { incident: upd.rows[0], action: act };
      }
      if (act === 'retest') {
        const refs = Array.isArray(cur.rows[0]['resource_refs']) ? (cur.rows[0]['resource_refs'] as unknown[]).map(String) : [];
        const diagnosis = await locateCommonCause({ pool: ctx.pool, nexus: ctx.nexus, wsHub: ctx.wsHub }, refs).catch(() => ({
          commonCauses: [],
          counterExamples: [],
        }));
        const upd = await ctx.pool.query<Record<string, unknown>>(
          `UPDATE incidents SET root_attempts = root_attempts + 1, updated_at = NOW() WHERE incident_id = $1::uuid RETURNING *`,
          [id],
        );
        return { incident: upd.rows[0], action: act, diagnosis };
      }
      if (act === 'heal') {
        const [leaked, stranded] = await Promise.all([
          sweepExpiredLeases(ctx.pool).catch(() => ({ slotsExpired: 0, holdsExpired: 0 })),
          recoverStrandedTasks(ctx.pool, ctx.eventQueue).catch(() => ({ running: 0, queued: 0, rework: 0 })),
        ]);
        const inc = await transitionIncident(ctx.pool, id, 'resolve', { ownerRef: request.townUser?.username ?? 'OWNER' }).catch(() => cur.rows[0]);
        return { incident: inc, action: act, healSummary: { leaked, stranded } };
      }
      const inc = await transitionIncident(ctx.pool, id, 'claim', { ownerRef: request.townUser?.username ?? 'OWNER' });
      return { incident: inc, action: act };
    });
  }

  app.post('/api/telemetry/export', async () => {
    const [samplesRes, spendRes] = await Promise.all([
      ctx.pool.query<Record<string, unknown>>(`SELECT sample_id, source_ref, metric, bucket_at, value, unit, quality FROM monitor_samples ORDER BY bucket_at DESC LIMIT 200`),
      ctx.pool.query<{ currency: string; total_cost: string; call_count: string }>(
        `SELECT COALESCE(currency, 'UNPRICED') AS currency, COALESCE(SUM(COALESCE(cost, cost_hold, 0)), 0)::text AS total_cost, COUNT(*)::text AS call_count
           FROM model_requests WHERE state <> 'VOID' GROUP BY COALESCE(currency, 'UNPRICED')`,
      ),
    ]);
    return {
      caliberVersion: 'v7.2-1',
      asOf: new Date().toISOString(),
      coverage: 'runtime+ledger',
      currencyTotals: spendRes.rows,
      exportedCount: samplesRes.rows.length,
      samples: samplesRes.rows,
    };
  });

  app.get('/api/backups/:id', async (request, reply) => {
    const { id } = request.params as { id: string };
    const res = await ctx.pool.query<Record<string, unknown>>(`SELECT * FROM backup_sets WHERE backup_id = $1::uuid`, [id]);
    if (!res.rows[0]) return reply.code(404).send({ error: 'NOT_FOUND' });
    return { backup: res.rows[0] };
  });

  app.delete('/api/backups/:id', async (request, reply) => {
    const { id } = request.params as { id: string };
    const res = await ctx.pool.query<Record<string, unknown>>(`DELETE FROM backup_sets WHERE backup_id = $1::uuid RETURNING backup_id`, [id]);
    if (!res.rows[0]) return reply.code(404).send({ error: 'NOT_FOUND' });
    return { deleted: true, backupId: id };
  });

  app.post('/api/backups/restore-preview', async (request, reply) => {
    const body = asObj(request.body);
    const out = await previewOrExecuteBackupRestore(ctx.pool, ctx, {
      ...(typeof body['backupId'] === 'string' ? { backupId: body['backupId'] } : {}),
      mode: 'PREVIEW',
    });
    return reply.code(out.statusCode).send(out.payload);
  });

  app.post('/api/backups/restore', async (request, reply) => {
    const body = asObj(request.body);
    const out = await previewOrExecuteBackupRestore(ctx.pool, ctx, {
      ...(typeof body['backupId'] === 'string' ? { backupId: body['backupId'] } : {}),
      mode: body['dryRun'] === true ? 'DRILL' : 'RESTORE',
      ...(typeof body['passphrase'] === 'string' ? { passphrase: body['passphrase'] } : {}),
      ...(typeof body['confirmationRef'] === 'string' ? { confirmationRef: body['confirmationRef'] } : {}),
      ...(typeof body['takeoverRef'] === 'string' ? { takeoverRef: body['takeoverRef'] } : {}),
    });
    return reply.code(out.statusCode).send(out.payload);
  });

  for (const act of ['check', 'resume-preview', 'cancel'] as const) {
    app.post(`/api/restore-cases/:id/${act}`, async (request, reply) => {
      const { id } = request.params as { id: string };
      if (act === 'cancel') {
        const res = await ctx.pool.query<Record<string, unknown>>(
          `UPDATE restore_cases SET state = 'CANCELLED', finished_at = NOW() WHERE restore_id = $1::uuid RETURNING *`,
          [id],
        );
        if (!res.rows[0]) return reply.code(404).send({ error: 'NOT_FOUND' });
        return { restoreCase: res.rows[0], action: act };
      }
      if (act === 'check') {
        const res = await ctx.pool.query<Record<string, unknown>>(
          `SELECT * FROM restore_cases WHERE restore_id = $1::uuid`,
          [id],
        );
        if (!res.rows[0]) return reply.code(404).send({ error: 'NOT_FOUND' });
        const row = res.rows[0];
        return {
          restoreCase: row,
          action: act,
          gaps: row['gaps'] ?? [],
          blockedScopes: row['blocked_scopes'] ?? [],
          resumable: row['mode'] !== 'DRILL',
        };
      }
      const res = await ctx.pool.query<Record<string, unknown>>(`SELECT * FROM restore_cases WHERE restore_id = $1::uuid`, [id]);
      if (!res.rows[0]) return reply.code(404).send({ error: 'NOT_FOUND' });
      return { restoreCase: res.rows[0], action: act, blockedScopes: res.rows[0]['blocked_scopes'] ?? [] };
    });
  }

  app.get('/api/privacy/:id', async (request, reply) => {
    const { id } = request.params as { id: string };
    const res = await ctx.pool.query<Record<string, unknown>>(`SELECT * FROM privacy_actions WHERE privacy_id = $1::uuid`, [id]);
    if (!res.rows[0]) return reply.code(404).send({ error: 'NOT_FOUND' });
    return { privacyAction: res.rows[0] };
  });

  app.post('/api/privacy', async (request, reply) => {
    const body = asObj(request.body);
    const res = await createPrivacyAction(ctx.pool, {
      subjectRef: String(body['subjectRef'] ?? 'owner'),
      scope: asObj(body['scope']),
      action: (body['action'] as 'PURGE' | 'EXPORT' | 'REVOKE' | undefined) ?? 'EXPORT',
      requestedBy: request.townUser?.username ?? 'OWNER',
    });
    return reply.code(201).send({ privacyAction: res });
  });

  for (const act of ['preview', 'cancel'] as const) {
    app.post(`/api/privacy/:id/${act}`, async (request, reply) => {
      const { id } = request.params as { id: string };
      const res =
        act === 'cancel'
          ? await ctx.pool.query<Record<string, unknown>>(
              `UPDATE privacy_actions SET status = 'CANCELLED' WHERE privacy_id = $1::uuid RETURNING *`,
              [id],
            )
          : await ctx.pool.query<Record<string, unknown>>(`SELECT * FROM privacy_actions WHERE privacy_id = $1::uuid`, [id]);
      if (!res.rows[0]) return reply.code(404).send({ error: 'NOT_FOUND' });
      return { privacyAction: res.rows[0], action: act };
    });
  }

  app.get('/api/preferences/:id', async (request, reply) => {
    const { id } = request.params as { id: string };
    const res = await ctx.pool.query<Record<string, unknown>>(`SELECT * FROM user_preferences WHERE preference_id = $1::uuid`, [id]);
    if (!res.rows[0]) return reply.code(404).send({ error: 'NOT_FOUND' });
    return { preference: res.rows[0] };
  });

  app.patch('/api/preferences/:id', async (request, reply) => {
    const { id } = request.params as { id: string };
    const body = asObj(request.body);
    const res = await ctx.pool.query<Record<string, unknown>>(
      `UPDATE user_preferences SET value = COALESCE($2::jsonb, value), updated_at = NOW() WHERE preference_id = $1::uuid RETURNING *`,
      [id, body['value'] !== undefined ? JSON.stringify(body['value']) : null],
    );
    if (!res.rows[0]) return reply.code(404).send({ error: 'NOT_FOUND' });
    return { preference: res.rows[0] };
  });

  app.delete('/api/preferences/:id', async (request, reply) => {
    const { id } = request.params as { id: string };
    const res = await ctx.pool.query<Record<string, unknown>>(`DELETE FROM user_preferences WHERE preference_id = $1::uuid RETURNING preference_id`, [id]);
    if (!res.rows[0]) return reply.code(404).send({ error: 'NOT_FOUND' });
    return { deleted: true, preferenceId: id };
  });
}
