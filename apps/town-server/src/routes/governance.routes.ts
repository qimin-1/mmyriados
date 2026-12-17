/**
 * V7.2 Wave 2 governance, auth aliases, config history, and permissions routes:
 *   /api/auth/{me,change-password,logout-all,sessions,sessions/:id/revoke,ws-ticket}
 *   /api/bootstrap/{save-step,recheck,finish}
 *   /api/config/{preview,restore,history,effective}
 *   /api/town/{state,resume-preview,capabilities,world}
 *   /api/permissions*
 */
import { createSessionToken, hashPassword, hashToken, verifyPassword } from '@ai-town/vault-security';
import type { FastifyInstance, FastifyReply } from 'fastify';
import { z } from 'zod';
import { WS_TICKET_PREFIX } from '../auth-hook.js';
import type { TownServerContext } from '../context.js';
import {
  GovernanceError,
  createPolicyGrant,
  getTownControlState,
  listConfigHistory,
  listEffectivePermissions,
  listPolicyGrants,
  previewConfigPatch,
  previewTownResume,
  redactConfigSnapshot,
  restoreConfigRevision,
  revokePolicyGrant,
} from '../services/governance-service.js';

function handleErr(reply: FastifyReply, err: unknown): FastifyReply {
  if (err instanceof GovernanceError) {
    return reply.code(err.status).send({
      error: err.code,
      message: err.message,
      ...(err.detail === undefined ? {} : { detail: err.detail }),
    });
  }
  throw err;
}

const CreateGrantSchema = z.object({
  principal: z.string().trim().min(1).max(128),
  resource: z.string().trim().min(1).max(256),
  actions: z.array(z.string().trim().min(1)).min(1),
  limits: z.record(z.string(), z.unknown()).optional(),
  startsAt: z.string().datetime().optional(),
  expiresAt: z.string().datetime().nullable().optional(),
  status: z.enum(['PENDING', 'ACTIVE']).optional(),
});

export function registerGovernanceRoutes(app: FastifyInstance, ctx: TownServerContext): void {
  // ---- Auth extensions (§16.2 /auth) ------------------------------------
  app.get('/api/auth/me', async (request, reply) => {
    if (!request.townUser) return reply.code(401).send({ error: 'UNAUTHENTICATED' });
    return {
      user: {
        userId: request.townUser.userId,
        username: request.townUser.username,
        role: request.townUser.role,
        sessionId: request.townUser.sessionId,
      },
    };
  });

  app.get('/api/auth/sessions', async (request) => {
    const res = await ctx.pool.query<Record<string, unknown>>(
      `SELECT s.session_id, s.user_id, u.username, u.role, s.created_at, s.expires_at, s.revoked_at
         FROM auth_sessions s JOIN users u ON u.user_id = s.user_id
        WHERE s.user_id = $1
        ORDER BY s.created_at DESC LIMIT 100`,
      [request.townUser?.userId],
    );
    return { sessions: res.rows };
  });

  app.post('/api/auth/sessions/:id/revoke', async (request, reply) => {
    const { id } = request.params as { id: string };
    const upd = await ctx.pool.query(
      `UPDATE auth_sessions SET revoked_at = COALESCE(revoked_at, NOW())
        WHERE session_id = $1 AND user_id = $2 RETURNING session_id`,
      [id, request.townUser?.userId],
    );
    if (!upd.rows[0]) return reply.code(404).send({ error: 'SESSION_NOT_FOUND' });
    return { ok: true, sessionId: id };
  });

  app.post('/api/auth/logout-all', async (request) => {
    const upd = await ctx.pool.query(
      `UPDATE auth_sessions SET revoked_at = NOW()
        WHERE user_id = $1 AND revoked_at IS NULL`,
      [request.townUser?.userId],
    );
    return { ok: true, revoked: upd.rowCount ?? 0 };
  });

  app.post('/api/auth/change-password', async (request, reply) => {
    const parsed = z.object({
      currentPassword: z.string().min(1),
      newPassword: z.string().min(6).max(256),
    }).safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({ error: 'INVALID_INPUT', issues: parsed.error.issues });
    const uRes = await ctx.pool.query<{ password_hash: string }>(
      `SELECT password_hash FROM users WHERE user_id = $1`,
      [request.townUser?.userId],
    );
    const row = uRes.rows[0];
    if (!row || !verifyPassword(parsed.data.currentPassword, row.password_hash)) {
      return reply.code(403).send({ error: 'INVALID_CREDENTIALS' });
    }
    const nextHash = hashPassword(parsed.data.newPassword);
    await ctx.pool.query(`UPDATE users SET password_hash = $2 WHERE user_id = $1`, [
      request.townUser?.userId,
      nextHash,
    ]);
    await ctx.pool.query(
      `UPDATE auth_sessions SET revoked_at = NOW()
        WHERE user_id = $1 AND session_id <> $2 AND revoked_at IS NULL`,
      [request.townUser?.userId, request.townUser?.sessionId],
    );
    return { ok: true };
  });

  app.post('/api/auth/ws-ticket', async (request) => {
    const { token } = createSessionToken();
    const ticket = `${WS_TICKET_PREFIX}${token}`;
    const expiresAt = new Date(Date.now() + 90_000);
    await ctx.pool.query(
      `INSERT INTO auth_sessions (user_id, token_hash, expires_at) VALUES ($1, $2, $3)`,
      [request.townUser?.userId, hashToken(ticket), expiresAt],
    );
    return { ticket, expiresAt: expiresAt.toISOString() };
  });

  // ---- Bootstrap step persistence (§16.2 /bootstrap) -------------------
  app.post('/api/bootstrap/save-step', async (request, reply) => {
    const parsed = z.object({ step: z.string().min(1).max(64), data: z.record(z.string(), z.unknown()).default({}) }).safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({ error: 'INVALID_INPUT', issues: parsed.error.issues });
    const snap = await ctx.configStore.patchConfig(
      'bootstrap.progress',
      { lastStep: parsed.data.step, data: redactConfigSnapshot(parsed.data.data), savedAt: new Date().toISOString() },
      request.townUser?.username ?? 'OWNER',
    );
    return { ok: true, version: snap.version, step: parsed.data.step };
  });

  app.post('/api/bootstrap/recheck', async () => {
    const [modelsRes, zonesRes, agentsRes] = await Promise.all([
      ctx.pool.query<{ cnt: string }>(`SELECT COUNT(*)::text AS cnt FROM api_models WHERE enabled = TRUE`),
      ctx.pool.query<{ cnt: string }>(`SELECT COUNT(*)::text AS cnt FROM zones WHERE runtime_status = 'ONLINE'`),
      ctx.pool.query<{ cnt: string }>(`SELECT COUNT(*)::text AS cnt FROM agents WHERE archived_at IS NULL`),
    ]);
    return {
      ok: true,
      readyModels: Number(modelsRes.rows[0]?.cnt ?? 0),
      onlineZones: Number(zonesRes.rows[0]?.cnt ?? 0),
      activeAgents: Number(agentsRes.rows[0]?.cnt ?? 0),
    };
  });

  app.post('/api/bootstrap/finish', async (request) => {
    const snap = await ctx.configStore.patchConfig(
      'bootstrap.completed_at',
      new Date().toISOString(),
      request.townUser?.username ?? 'OWNER',
    );
    return { ok: true, version: snap.version };
  });

  // ---- Config preview/restore/history/effective (§16.2 /config) --------
  app.post('/api/config/preview', async (request, reply) => {
    const parsed = z.object({
      updates: z.record(z.string(), z.unknown()),
      expectedVersion: z.number().int().positive().optional(),
    }).safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({ error: 'INVALID_INPUT', issues: parsed.error.issues });
    return previewConfigPatch(ctx.configStore, parsed.data.updates, parsed.data.expectedVersion);
  });

  app.post('/api/config/restore', async (request, reply) => {
    const parsed = z.object({
      targetRev: z.number().int().positive(),
      expectedVersion: z.number().int().positive().optional(),
    }).safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({ error: 'INVALID_INPUT', issues: parsed.error.issues });
    try {
      const restored = await restoreConfigRevision(ctx.pool, ctx.configStore, {
        targetRev: parsed.data.targetRev,
        actorRef: request.townUser?.username ?? 'OWNER',
        ...(parsed.data.expectedVersion !== undefined ? { expectedVersion: parsed.data.expectedVersion } : {}),
      });
      ctx.runtimeConfig?.invalidate();
      return restored;
    } catch (err) {
      return handleErr(reply, err);
    }
  });

  app.get('/api/config/history', async (request) => {
    const q = request.query as { limit?: string };
    return { history: await listConfigHistory(ctx.pool, Number(q.limit ?? 50)) };
  });

  app.get('/api/config/effective', async () => {
    const snap = await ctx.configStore.getSnapshot();
    const runtimeProfile = await ctx.runtimeConfig?.getRuntimeProfile().catch(() => null);
    return { version: snap.version, values: redactConfigSnapshot(snap.values), ...(runtimeProfile ? { runtimeProfile } : {}) };
  });

  // ---- Town control & read-only projections (§16.2 /town) --------------
  app.get('/api/town/state', async () => {
    const state = await getTownControlState(ctx.pool, ctx.configStore);
    return {
      ...state,
      emergencyStopped: state.emergencyStop.stopped,
      stopState: state.control.stop_state,
      epoch: Number(state.control.epoch),
    };
  });
  app.post('/api/town/resume-preview', async () => previewTownResume(ctx.pool));
  app.get('/api/town/capabilities', async () => {
    const res = await ctx.pool.query<Record<string, unknown>>(
      `SELECT zone_id, display_name, category, adapter_type, runtime_status, has_gui_screen, manifest_json
         FROM zones ORDER BY zone_id ASC`,
    );
    return { capabilities: res.rows };
  });
  app.get('/api/town/world', async () => {
    const [zonesRes, agentsRes, leasesRes] = await Promise.all([
      ctx.pool.query<Record<string, unknown>>(
        `SELECT zone_id, display_name, category, adapter_type, grid_x, grid_z,
                ui_schema_json -> 'building_style' AS building_style,
                runtime_status, max_action_slots, has_gui_screen
           FROM zones ORDER BY category, zone_id`,
      ),
      ctx.pool.query<Record<string, unknown>>(
        `SELECT agent_id, display_name, role, current_zone_id, lifecycle_state
           FROM agents WHERE archived_at IS NULL ORDER BY agent_id`,
      ),
      ctx.pool.query<{ zone_id: string; active_count: string }>(
        `SELECT zone_id, COUNT(*)::text AS active_count
           FROM zone_leases
          WHERE released_at IS NULL AND plane = 'ACTION'
          GROUP BY zone_id`,
      ),
    ]);
    const activeByZone = new Map<string, number>();
    for (const row of leasesRes.rows) {
      activeByZone.set(row.zone_id, Number(row.active_count));
    }
    const zones = zonesRes.rows.map((row) => ({
      ...row,
      active_slots: activeByZone.get(String(row['zone_id'] ?? '')) ?? 0,
    }));
    return { zones, agents: agentsRes.rows };
  });

  // ---- Permissions (D38 /permissions) ----------------------------------
  app.get('/api/permissions', async (request) => {
    const q = request.query as { principal?: string; resource?: string; status?: string; limit?: string };
    return {
      permissions: await listPolicyGrants(ctx.pool, {
        ...(q.principal ? { principal: q.principal } : {}),
        ...(q.resource ? { resource: q.resource } : {}),
        ...(q.status ? { status: q.status } : {}),
        ...(q.limit ? { limit: Number(q.limit) } : {}),
      }),
    };
  });

  app.get('/api/permissions/effective', async (request) => {
    const q = request.query as { principal?: string };
    return { permissions: await listEffectivePermissions(ctx.pool, q.principal) };
  });

  app.get('/api/permissions/:id', async (request, reply) => {
    const { id } = request.params as { id: string };
    const res = await ctx.pool.query<Record<string, unknown>>(`SELECT * FROM policy_grants WHERE grant_id = $1`, [id]);
    if (!res.rows[0]) return reply.code(404).send({ error: 'GRANT_NOT_FOUND' });
    return { permission: res.rows[0] };
  });

  app.post('/api/permissions', async (request, reply) => {
    const parsed = CreateGrantSchema.safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({ error: 'INVALID_INPUT', issues: parsed.error.issues });
    const permission = await createPolicyGrant(ctx.pool, {
      principal: parsed.data.principal,
      resource: parsed.data.resource,
      actions: parsed.data.actions,
      ...(parsed.data.limits ? { limits: parsed.data.limits } : {}),
      ...(parsed.data.startsAt ? { startsAt: new Date(parsed.data.startsAt) } : {}),
      ...(parsed.data.expiresAt !== undefined
        ? { expiresAt: parsed.data.expiresAt ? new Date(parsed.data.expiresAt) : null }
        : {}),
      approvedBy: request.townUser?.username ?? 'OWNER',
      ...(parsed.data.status ? { status: parsed.data.status } : {}),
    });
    return reply.code(201).send({ permission });
  });

  app.post('/api/permissions/request', async (request, reply) => {
    const parsed = CreateGrantSchema.safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({ error: 'INVALID_INPUT', issues: parsed.error.issues });
    const permission = await createPolicyGrant(ctx.pool, {
      principal: parsed.data.principal,
      resource: parsed.data.resource,
      actions: parsed.data.actions,
      ...(parsed.data.limits ? { limits: parsed.data.limits } : {}),
      ...(parsed.data.startsAt ? { startsAt: new Date(parsed.data.startsAt) } : {}),
      ...(parsed.data.expiresAt !== undefined
        ? { expiresAt: parsed.data.expiresAt ? new Date(parsed.data.expiresAt) : null }
        : {}),
      approvedBy: request.townUser?.username ?? 'OWNER',
      status: 'PENDING',
    });
    return reply.code(201).send({ permission });
  });

  app.post('/api/permissions/preview', async (request, reply) => {
    const parsed = CreateGrantSchema.safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({ error: 'INVALID_INPUT', issues: parsed.error.issues });
    const existing = await listEffectivePermissions(ctx.pool, parsed.data.principal);
    return {
      principal: parsed.data.principal,
      resource: parsed.data.resource,
      actions: parsed.data.actions,
      existingGrantCount: existing.length,
    };
  });

  app.post('/api/permissions/:id/revoke', async (request, reply) => {
    const { id } = request.params as { id: string };
    try {
      return { permission: await revokePolicyGrant(ctx.pool, id) };
    } catch (err) {
      return handleErr(reply, err);
    }
  });
}
