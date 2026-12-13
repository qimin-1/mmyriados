import { AutonomyModeSchema } from '@ai-town/shared-types';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import type { TownServerContext } from '../context.js';
import { approvalExpiresAt } from '../services/approval-ttl.js';
import { isDestructiveTool } from '../services/delete-intent.js';
import { isMunicipalTool } from '../services/municipal-tool-executor.js';
import { readZoneToolsMap } from '../services/zone-tools-map.js';

const PatchZoneSchema = z.object({
  display_name: z.string().min(1).max(128).optional(),
  autonomy_override: AutonomyModeSchema.nullable().optional(),
  max_action_slots: z.number().int().min(1).max(32).optional(),
  lease_ttl_sec: z.number().int().min(30).max(3600).optional(),
  idle_sleep_sec: z.number().int().min(30).max(86400).optional(),
  daily_virtual_quota: z.number().int().positive().nullable().optional(),
  runtime_status: z.enum(['ONLINE', 'SLEEPING', 'STARTING', 'UNHEALTHY', 'DISABLED']).optional(),
});

const FoundryWishSchema = z.object({
  wishText: z.string().trim().min(3).max(4000),
  displayName: z.string().trim().min(1).max(128).optional(),
  targetZoneSlug: z.string().trim().min(1).max(48).optional(),
});

const FoundryImportRepoSchema = z.object({
  repoUrl: z.string().url(),
  branch: z.string().trim().min(1).max(128).optional(),
  displayName: z.string().trim().min(1).max(128).optional(),
  strategyHint: z.enum(['PEEL_AND_WRAP', 'REWRITE', 'BRIDGE']).optional(),
});

export function registerZonesFoundryRoutes(
  app: FastifyInstance,
  ctx: TownServerContext,
): void {
  app.get('/api/zones', async () => {
    const [zonesRes, leasesRes] = await Promise.all([
      ctx.pool.query<Record<string, unknown>>(
        `SELECT * FROM zones ORDER BY category, zone_id`,
      ),
      ctx.pool.query<{ zone_id: string; active_count: string }>(
        `SELECT zone_id, COUNT(*)::text AS active_count
         FROM zone_leases
         WHERE released_at IS NULL AND plane = 'ACTION'
         GROUP BY zone_id`,
      ),
    ]);

    const leaseCounts = new Map<string, number>();
    for (const row of leasesRes.rows) {
      leaseCounts.set(row.zone_id, Number(row.active_count));
    }

    const awakeMap = new Map(
      ctx.supervisor.getAwakeZones().map((z) => [z.zoneId, z]),
    );

    const zones = zonesRes.rows.map((row) => {
      const zoneId = String(row['zone_id']);
      /*
       * `active_slots` is the name the console reads — the socket projection in
       * `world.routes.ts` emits it, but the REST path never did, so the building panel's
       * "槽位 N/M" always read 0. Both names are emitted: the console's existing read starts
       * working, and `active_action_leases` keeps its current consumers.
       */
      const leases = leaseCounts.get(zoneId) ?? 0;
      return {
        ...row,
        active_slots: leases,
        active_action_leases: leases,
        process_awake: awakeMap.has(zoneId),
      };
    });

    return { zones };
  });

  app.patch('/api/zones/:id', async (request, reply) => {
    const { id } = request.params as { id: string };
    const parsed = PatchZoneSchema.safeParse(request.body);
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
      const cur = await ctx.pool.query(`SELECT * FROM zones WHERE zone_id = $1`, [id]);
      if (cur.rowCount === 0) return reply.code(404).send({ error: 'NOT_FOUND' });
      return { zone: cur.rows[0] };
    }

    const res = await ctx.pool.query(
      `UPDATE zones SET ${updates.join(', ')}, updated_at = NOW() WHERE zone_id = $1 RETURNING *`,
      values,
    );
    if (res.rowCount === 0) {
      return reply.code(404).send({ error: 'NOT_FOUND', message: `Zone ${id} not found` });
    }
    return { zone: res.rows[0] };
  });

  /*
   * Runs one tool a zone actually declares.
   *
   * `quick_action_buttons` widgets name a tool and the console drew three
   * hardcoded lifecycle buttons instead, so a foundry zone's own actions were
   * unreachable from the UI that advertises them. The declaration is checked
   * first: a zone id is not permission to run arbitrary tools in its name.
   */
  app.post('/api/zones/:id/invoke-tool', async (request, reply) => {
    const { id } = request.params as { id: string };
    const parsed = z
      .object({ tool: z.string().trim().min(1).max(96), args: z.record(z.string(), z.unknown()).optional() })
      .safeParse(request.body ?? {});
    if (!parsed.success) {
      return reply.code(400).send({ error: 'INVALID_INPUT', issues: parsed.error.issues });
    }
    const zoneRes = await ctx.pool.query<{ ui_schema_json: unknown }>(
      'SELECT ui_schema_json FROM zones WHERE zone_id = $1',
      [id],
    );
    if (zoneRes.rowCount === 0) return reply.code(404).send({ error: 'NOT_FOUND' });

    const declared = new Set<string>();
    const schema = zoneRes.rows[0]?.ui_schema_json as { tools?: Array<{ name?: unknown }> } | null;
    for (const tool of schema?.tools ?? []) {
      if (typeof tool.name === 'string') declared.add(tool.name);
    }
    for (const tool of (await readZoneToolsMap(ctx.dataDir, id)).tools) {
      declared.add(tool.function.name);
    }
    if (isMunicipalTool(parsed.data.tool)) declared.add(parsed.data.tool);

    if (!declared.has(parsed.data.tool)) {
      return reply.code(400).send({
        error: 'UNKNOWN_TOOL',
        message: `zone ${id} does not declare tool ${parsed.data.tool}`,
        declared: [...declared],
      });
    }
    /*
     * A console invocation has no task, so there is nowhere for the external
     * delete gate to park an approval. Refusing is the safe direction and says
     * so; the same tool still works from an agent task, where approvals exist.
     */
    if (isDestructiveTool(parsed.data.tool, parsed.data.args ?? {})) {
      reply.code(409);
      return {
        error: 'NEEDS_TASK',
        message: 'destructive tools need a task so the deletion can be approved; run it from an agent task',
      };
    }
    if (!ctx.invokeZoneTool) {
      return reply.code(503).send({ error: 'DISPATCHER_UNAVAILABLE' });
    }
    const result = await ctx.invokeZoneTool({
      zoneId: id,
      toolName: parsed.data.tool,
      args: parsed.data.args ?? {},
    });
    return { ok: true, ...result };
  });

  app.post('/api/zones/:id/pause', async (request, reply) => {
    const { id } = request.params as { id: string };
    const res = await ctx.pool.query(
      `UPDATE zones SET runtime_status = 'DISABLED', updated_at = NOW() WHERE zone_id = $1 RETURNING zone_id`,
      [id],
    );
    if (res.rowCount === 0) {
      return reply.code(404).send({ error: 'NOT_FOUND', message: `Zone ${id} not found` });
    }
    const pausedSchedules = await ctx.chrono.pauseZoneSchedules(ctx.pool, id);
    await ctx.supervisor.stopZone(id, 'STOPPED');
    ctx.wsHub.publishVisual('ZONE_PROGRESS_UPDATED', { zoneId: id, runtimeStatus: 'DISABLED' });
    return { ok: true, zoneId: id, runtimeStatus: 'DISABLED', pausedSchedules };
  });

  app.post('/api/zones/:id/resume', async (request, reply) => {
    const { id } = request.params as { id: string };
    const existing = await ctx.pool.query<{ adapter_type: string }>(
      `SELECT adapter_type FROM zones WHERE zone_id = $1`,
      [id],
    );
    if (existing.rowCount === 0) {
      return reply.code(404).send({ error: 'NOT_FOUND', message: `Zone ${id} not found` });
    }
    const nextStatus = existing.rows[0]!.adapter_type === 'INTERNAL' ? 'ONLINE' : 'SLEEPING';
    await ctx.pool.query(
      `UPDATE zones SET runtime_status = $2, updated_at = NOW() WHERE zone_id = $1`,
      [id, nextStatus],
    );
    const ownerTz = await ctx.configStore.getValue('global.owner_timezone').catch(() => 'Asia/Shanghai');
    const resumedSchedules = await ctx.chrono.resumeZoneSchedules(ctx.pool, id, ownerTz);

    // Chain #3: whatever queued up while this zone was paused is woken here.
    // Without this the zone reports ONLINE while its backlog sits in QUEUED
    // forever, because nothing else re-scans a zone that never changed state.
    const parked = await ctx.pool.query<{ task_id: string; assigned_agent_id: string | null }>(
      `SELECT task_id, assigned_agent_id FROM tasks
        WHERE target_zone_id = $1 AND status = 'QUEUED'
        ORDER BY priority DESC, created_at ASC
        LIMIT 50`,
      [id],
    );
    let wokenTasks = 0;
    for (const row of parked.rows) {
      if (!row.assigned_agent_id) continue;
      await ctx.eventQueue.enqueueEvent(ctx.pool, {
        eventType: 'TASK_DISPATCH',
        targetAgentId: row.assigned_agent_id,
        priority: 100,
        urgent: true,
        payload: { taskId: row.task_id, fromZoneResume: true, zoneId: id },
      });
      wokenTasks += 1;
    }
    ctx.wsHub.publishVisual('ZONE_PROGRESS_UPDATED', { zoneId: id, runtimeStatus: nextStatus });
    return { ok: true, zoneId: id, runtimeStatus: nextStatus, resumedSchedules, wokenTasks };
  });

  app.post('/api/zones/:id/restart', async (request, reply) => {
    const { id } = request.params as { id: string };
    const existing = await ctx.pool.query<{ adapter_type: string }>(
      `SELECT adapter_type FROM zones WHERE zone_id = $1`,
      [id],
    );
    if (existing.rowCount === 0) {
      return reply.code(404).send({ error: 'NOT_FOUND', message: `Zone ${id} not found` });
    }
    await ctx.supervisor.stopZone(id, 'STOPPED');
    const nextStatus = existing.rows[0]!.adapter_type === 'INTERNAL' ? 'ONLINE' : 'SLEEPING';
    await ctx.pool.query(
      `UPDATE zones SET runtime_status = $2, updated_at = NOW() WHERE zone_id = $1`,
      [id, nextStatus],
    );
    ctx.wsHub.publishVisual('ZONE_PROGRESS_UPDATED', { zoneId: id, runtimeStatus: nextStatus });
    return { ok: true, zoneId: id, runtimeStatus: nextStatus };
  });

  // Permanent zone deletion MUST go through approval_requests (DELETE_OP)
  app.delete('/api/zones/:id', async (request, reply) => {
    const { id } = request.params as { id: string };
    const existing = await ctx.pool.query(`SELECT zone_id, display_name FROM zones WHERE zone_id = $1`, [id]);
    if (existing.rowCount === 0) {
      return reply.code(404).send({ error: 'NOT_FOUND', message: `Zone ${id} not found` });
    }

    const approvalRes = await ctx.pool.query<{ approval_id: string }>(
      `INSERT INTO approval_requests
         (agent_id, zone_id, risk_category, action_summary, frozen_call_args, status, expires_at)
       VALUES ($1, $2, 'DELETE_OP', $3, $4::jsonb, 'PENDING', $5)
       RETURNING approval_id`,
      [
        request.townUser?.username ?? 'OWNER',
        id,
        `Permanent delete zone ${id}`,
        JSON.stringify({ action: 'DELETE_ZONE', zoneId: id }),
        approvalExpiresAt(),
      ],
    );
    const approvalId = approvalRes.rows[0]!.approval_id;

    ctx.wsHub.publishAlert('APPROVAL_REQUIRED', {
      approvalId,
      riskCategory: 'DELETE_OP',
      zoneId: id,
      actionSummary: `Permanent delete zone ${id}`,
    });

    return reply.code(202).send({
      ok: true,
      pendingApproval: true,
      approvalId,
      riskCategory: 'DELETE_OP',
      zoneId: id,
    });
  });

  app.post('/api/foundry/wish', async (request, reply) => {
    const parsed = FoundryWishSchema.safeParse(request.body);
    if (!parsed.success) {
      return reply.code(400).send({ error: 'INVALID_INPUT', issues: parsed.error.issues });
    }

    const title = parsed.data.displayName
      ? `Foundry Wish: ${parsed.data.displayName}`
      : `Foundry Wish: ${parsed.data.wishText.slice(0, 64)}`;

    const taskRes = await ctx.pool.query<{ task_id: string }>(
      `INSERT INTO tasks
         (target_zone_id, assigned_agent_id, reviewer_agent_id, title, objective_spec,
          priority, status, virtual_token_limit)
       VALUES ('zone.foundry', 'foundry-architect', 'mayor', $1, $2::jsonb, 60, 'QUEUED', 500000)
       RETURNING task_id`,
      [
        title,
        JSON.stringify({
          kind: 'FOUNDRY_WISH',
          wishText: parsed.data.wishText,
          displayName: parsed.data.displayName ?? null,
          targetZoneSlug: parsed.data.targetZoneSlug ?? null,
        }),
      ],
    );
    const taskId = taskRes.rows[0]!.task_id;

    await ctx.eventQueue.enqueueEvent(ctx.pool, {
      eventType: 'TASK_DISPATCH',
      targetAgentId: 'foundry-architect',
      priority: 60,
      payload: { taskId, targetZoneId: 'zone.foundry', kind: 'FOUNDRY_WISH' },
    });

    return reply.code(202).send({
      ok: true,
      taskId,
      targetZoneId: 'zone.foundry',
      status: 'QUEUED',
    });
  });

  app.post('/api/foundry/import-repo', async (request, reply) => {
    const parsed = FoundryImportRepoSchema.safeParse(request.body);
    if (!parsed.success) {
      return reply.code(400).send({ error: 'INVALID_INPUT', issues: parsed.error.issues });
    }

    const title = parsed.data.displayName
      ? `Foundry Import: ${parsed.data.displayName}`
      : `Foundry Import: ${parsed.data.repoUrl}`;

    const taskRes = await ctx.pool.query<{ task_id: string }>(
      `INSERT INTO tasks
         (target_zone_id, assigned_agent_id, reviewer_agent_id, title, objective_spec,
          priority, status, virtual_token_limit)
       VALUES ('zone.foundry', 'foundry-architect', 'mayor', $1, $2::jsonb, 60, 'QUEUED', 500000)
       RETURNING task_id`,
      [
        title,
        JSON.stringify({
          kind: 'FOUNDRY_IMPORT_REPO',
          repoUrl: parsed.data.repoUrl,
          branch: parsed.data.branch ?? null,
          displayName: parsed.data.displayName ?? null,
          strategyHint: parsed.data.strategyHint ?? null,
        }),
      ],
    );
    const taskId = taskRes.rows[0]!.task_id;

    await ctx.eventQueue.enqueueEvent(ctx.pool, {
      eventType: 'TASK_DISPATCH',
      targetAgentId: 'foundry-architect',
      priority: 60,
      payload: { taskId, targetZoneId: 'zone.foundry', kind: 'FOUNDRY_IMPORT_REPO' },
    });

    return reply.code(202).send({
      ok: true,
      taskId,
      targetZoneId: 'zone.foundry',
      status: 'QUEUED',
    });
  });
}
