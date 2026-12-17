/**
 * V7.2 Wave 3 routes (§16.2):
 *   /api/zones/:zoneId/releases*, /api/capability-readiness*, /api/foundry*,
 *   /api/intakes/:id/waiters, /api/zones/:id/{drain,quarantine,test,move,upgrade-preview,upgrade,rollback,export,retire-preview}
 */
import type { FastifyInstance, FastifyReply } from 'fastify';
import { z } from 'zod';
import type { TownServerContext } from '../context.js';
import {
  ReleaseError,
  activateZoneRelease,
  attachCapabilityWaiter,
  computeReleaseDigest,
  createOrGetFoundryBuild,
  diffZoneReleases,
  getFoundryBuild,
  listCapabilityReadiness,
  listFoundryBuilds,
  listIntakeWaiters,
  listZoneReleases,
  recheckCapabilityReadiness,
  stageZoneRelease,
  transitionFoundryBuild,
  trialZoneRelease,
  verifyZoneRelease,
} from '../services/release-readiness-service.js';

function handleErr(reply: FastifyReply, err: unknown): FastifyReply {
  if (err instanceof ReleaseError) {
    return reply.code(err.status).send({
      error: err.code,
      message: err.message,
      ...(err.detail === undefined ? {} : { detail: err.detail }),
    });
  }
  throw err;
}

export function registerReleasesFoundryRoutes(app: FastifyInstance, ctx: TownServerContext): void {
  // ---- Zone releases (D53) ---------------------------------------------
  app.get('/api/zones/:zoneId/releases', async (request) => {
    const { zoneId } = request.params as { zoneId: string };
    return { releases: await listZoneReleases(ctx.pool, zoneId) };
  });

  app.post('/api/zones/:zoneId/releases', async (request, reply) => {
    const { zoneId } = request.params as { zoneId: string };
    const parsed = z.object({
      semver: z.string().trim().min(1).max(48),
      source: z.record(z.string(), z.unknown()).default({}),
      digest: z.string().optional(),
      packagePath: z.string().optional(),
      manifest: z.record(z.string(), z.unknown()).optional(),
      tools: z.array(z.unknown()).optional(),
      probes: z.array(z.unknown()).optional(),
      dataVersion: z.number().int().positive().optional(),
    }).safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({ error: 'INVALID_INPUT', issues: parsed.error.issues });
    const release = await stageZoneRelease(ctx.pool, {
      zoneId,
      semver: parsed.data.semver,
      source: parsed.data.source,
      digest: parsed.data.digest ?? computeReleaseDigest(parsed.data),
      ...(parsed.data.packagePath !== undefined ? { packagePath: parsed.data.packagePath } : {}),
      ...(parsed.data.manifest !== undefined ? { manifest: parsed.data.manifest } : {}),
      ...(parsed.data.tools !== undefined ? { tools: parsed.data.tools } : {}),
      ...(parsed.data.probes !== undefined ? { probes: parsed.data.probes } : {}),
      ...(parsed.data.dataVersion !== undefined ? { dataVersion: parsed.data.dataVersion } : {}),
    });
    return reply.code(201).send({ release });
  });

  app.post('/api/zones/:zoneId/releases/:id/verify', async (request, reply) => {
    const { id } = request.params as { id: string };
    const body = (request.body ?? {}) as { reportRef?: string };
    try {
      return { release: await verifyZoneRelease(ctx.pool, id, body.reportRef) };
    } catch (err) {
      return handleErr(reply, err);
    }
  });

  app.post('/api/zones/:zoneId/releases/:id/trial', async (request, reply) => {
    const { id } = request.params as { id: string };
    const parsed = z.object({
      passed: z.boolean().default(true),
      trialRef: z.string().trim().min(1).max(256),
      capability: z.string().optional(),
    }).safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({ error: 'INVALID_INPUT', issues: parsed.error.issues });
    try {
      return await trialZoneRelease(ctx.pool, id, {
        passed: parsed.data.passed,
        trialRef: parsed.data.trialRef,
        ...(parsed.data.capability ? { capability: parsed.data.capability } : {}),
      });
    } catch (err) {
      return handleErr(reply, err);
    }
  });

  app.post('/api/zones/:zoneId/releases/:id/request-publish', async (request, reply) => {
    const { zoneId, id } = request.params as { zoneId: string; id: string };
    const rels = await listZoneReleases(ctx.pool, zoneId);
    const rel = rels.find((r) => r.release_id === id);
    if (!rel) return reply.code(404).send({ error: 'RELEASE_NOT_FOUND' });
    const appRes = await ctx.pool.query<{ approval_id: string }>(
      `INSERT INTO approval_requests
         (agent_id, zone_id, risk_category, action_summary, frozen_call_args, status)
       VALUES ('mayor', $1, 'NEW_ZONE_INSTALL', $2, $3::jsonb, 'PENDING')
       RETURNING approval_id`,
      [zoneId, `发布区域 ${zoneId} 版本 ${rel.semver}`, JSON.stringify({ releaseId: id, semver: rel.semver })],
    );
    return reply.code(201).send({ approvalId: appRes.rows[0]!.approval_id, releaseId: id });
  });

  app.post('/api/zones/:zoneId/releases/:id/activate', async (request, reply) => {
    const { id } = request.params as { id: string };
    const body = (request.body ?? {}) as { capability?: string };
    try {
      return await activateZoneRelease(ctx.pool, id, body.capability);
    } catch (err) {
      return handleErr(reply, err);
    }
  });

  app.get('/api/zones/:zoneId/releases/:id/diff', async (request, reply) => {
    const { zoneId, id } = request.params as { zoneId: string; id: string };
    try {
      return await diffZoneReleases(ctx.pool, zoneId, id);
    } catch (err) {
      return handleErr(reply, err);
    }
  });

  // ---- Zone lifecycle extensions (§16.2 /zones) ------------------------
  app.post('/api/zones/:id/drain', async (request, reply) => {
    const { id } = request.params as { id: string };
    const upd = await ctx.pool.query(
      `UPDATE zones SET runtime_status = 'SLEEPING', updated_at = NOW() WHERE zone_id = $1 RETURNING *`,
      [id],
    );
    if (!upd.rows[0]) return reply.code(404).send({ error: 'ZONE_NOT_FOUND' });
    return { zone: upd.rows[0], drained: true };
  });

  app.post('/api/zones/:id/quarantine', async (request, reply) => {
    const { id } = request.params as { id: string };
    const upd = await ctx.pool.query(
      `UPDATE zones SET runtime_status = 'DISABLED', updated_at = NOW() WHERE zone_id = $1 RETURNING *`,
      [id],
    );
    if (!upd.rows[0]) return reply.code(404).send({ error: 'ZONE_NOT_FOUND' });
    return { zone: upd.rows[0], quarantined: true };
  });

  app.post('/api/zones/:id/test', async (request) => {
    const { id } = request.params as { id: string };
    const rels = await listZoneReleases(ctx.pool, id);
    return { zoneId: id, releasesCount: rels.length, activeRelease: rels.find((r) => r.state === 'ACTIVE') ?? null };
  });

  app.post('/api/zones/:id/move', async (request, reply) => {
    const { id } = request.params as { id: string };
    const parsed = z.object({ gridX: z.number().int(), gridZ: z.number().int(), layer: z.number().int().default(0) }).safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({ error: 'INVALID_INPUT', issues: parsed.error.issues });
    await ctx.pool.query(`UPDATE zone_plots SET vacated_at = NOW() WHERE zone_id = $1 AND vacated_at IS NULL`, [id]);
    const ins = await ctx.pool.query<Record<string, unknown>>(
      `INSERT INTO zone_plots (zone_id, layer, grid_x, grid_z) VALUES ($1, $2, $3, $4) RETURNING *`,
      [id, parsed.data.layer, parsed.data.gridX, parsed.data.gridZ],
    );
    return { plot: ins.rows[0] };
  });

  app.post('/api/zones/:id/upgrade-preview', async (request) => {
    const { id } = request.params as { id: string };
    const rels = await listZoneReleases(ctx.pool, id);
    return { zoneId: id, active: rels.find((r) => r.state === 'ACTIVE') ?? null, candidates: rels.filter((r) => r.state !== 'ACTIVE') };
  });

  app.post('/api/zones/:id/upgrade', async (request, reply) => {
    const { id } = request.params as { id: string };
    const parsed = z.object({ releaseId: z.string().uuid(), capability: z.string().optional() }).safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({ error: 'INVALID_INPUT', issues: parsed.error.issues });
    try {
      return await activateZoneRelease(ctx.pool, parsed.data.releaseId, parsed.data.capability ?? `${id}.default`);
    } catch (err) {
      return handleErr(reply, err);
    }
  });

  app.post('/api/zones/:id/rollback', async (request, reply) => {
    const { id } = request.params as { id: string };
    const rels = await listZoneReleases(ctx.pool, id);
    const prev = rels.find((r) => r.state === 'RETIRED');
    if (!prev) return reply.code(404).send({ error: 'NO_PREVIOUS_RELEASE' });
    await ctx.pool.query(`UPDATE zone_releases SET state = 'RETIRED' WHERE zone_id = $1 AND state = 'ACTIVE'`, [id]);
    const upd = await ctx.pool.query(`UPDATE zone_releases SET state = 'ACTIVE', updated_at = NOW() WHERE release_id = $1 RETURNING *`, [
      prev.release_id,
    ]);
    return { release: upd.rows[0] };
  });

  app.get('/api/zones/:id/export', async (request) => {
    const { id } = request.params as { id: string };
    const rels = await listZoneReleases(ctx.pool, id);
    return { zoneId: id, releases: rels };
  });

  app.post('/api/zones/:id/retire-preview', async (request) => {
    const { id } = request.params as { id: string };
    const openTasks = await ctx.pool.query<{ cnt: string }>(
      `SELECT COUNT(*)::text AS cnt FROM tasks WHERE target_zone_id = $1 AND status NOT IN ('COMPLETED','FAILED_ESCALATED','CANCELLED')`,
      [id],
    );
    return { zoneId: id, blockingOpenTasks: Number(openTasks.rows[0]?.cnt ?? 0) };
  });

  // ---- Capability readiness (D93) --------------------------------------
  app.get('/api/capability-readiness', async (request) => {
    const q = request.query as { releaseId?: string; state?: string };
    return {
      readiness: await listCapabilityReadiness(ctx.pool, {
        ...(q.releaseId ? { releaseId: q.releaseId } : {}),
        ...(q.state ? { state: q.state } : {}),
      }),
    };
  });

  app.post('/api/capability-readiness/recheck', async (request, reply) => {
    const parsed = z.object({
      releaseId: z.string().uuid(),
      capability: z.string().trim().min(1),
      supervisorRef: z.string().optional(),
      subscriptionReceipts: z.array(z.unknown()).optional(),
      trialRef: z.string().nullable().optional(),
    }).safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({ error: 'INVALID_INPUT', issues: parsed.error.issues });
    const readiness = await recheckCapabilityReadiness(ctx.pool, {
      releaseId: parsed.data.releaseId,
      capability: parsed.data.capability,
      ...(parsed.data.supervisorRef !== undefined ? { supervisorRef: parsed.data.supervisorRef } : {}),
      ...(parsed.data.subscriptionReceipts !== undefined
        ? { subscriptionReceipts: parsed.data.subscriptionReceipts }
        : {}),
      ...(parsed.data.trialRef !== undefined ? { trialRef: parsed.data.trialRef } : {}),
    });
    return { readiness };
  });

  // ---- Foundry builds (D54) & intake waiters (D87) ---------------------
  app.get('/api/foundry', async (request) => {
    const q = request.query as { status?: string };
    return { builds: await listFoundryBuilds(ctx.pool, q.status) };
  });

  app.get('/api/foundry/:id', async (request, reply) => {
    const { id } = request.params as { id: string };
    const build = await getFoundryBuild(ctx.pool, id);
    if (!build) return reply.code(404).send({ error: 'BUILD_NOT_FOUND' });
    return { build };
  });

  app.post('/api/foundry/import-package', async (request, reply) => {
    const parsed = z.object({
      wishKey: z.string().trim().min(1).max(256),
      zoneId: z.string().trim().min(1).max(64).optional(),
      packageDigest: z.string().trim().min(8).max(128),
      sourceRef: z.string().trim().min(1).max(512),
    }).safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({ error: 'INVALID_INPUT', issues: parsed.error.issues });
    const build = await createOrGetFoundryBuild(ctx.pool, {
      wishKey: parsed.data.wishKey,
      ...(parsed.data.zoneId ? { zoneId: parsed.data.zoneId } : {}),
      candidateSet: [{ kind: 'OFFLINE_PACKAGE', sourceRef: parsed.data.sourceRef, digest: parsed.data.packageDigest }],
      recipe: { mode: 'OFFLINE_IMPORT', sourceRef: parsed.data.sourceRef },
    });
    return reply.code(201).send({ build });
  });

  app.post('/api/foundry/:id/select', async (request, reply) => {
    const { id } = request.params as { id: string };
    const parsed = z
      .object({
        source: z.record(z.string(), z.unknown()).optional(),
        candidateId: z.string().trim().min(1).optional(),
      })
      .safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({ error: 'INVALID_INPUT', issues: parsed.error.issues });
    const source = parsed.data.source ?? (parsed.data.candidateId ? { candidateId: parsed.data.candidateId } : null);
    if (!source) return reply.code(400).send({ error: 'SOURCE_OR_CANDIDATE_REQUIRED' });
    try {
      return { build: await transitionFoundryBuild(ctx.pool, id, { status: 'SELECTED', selectedSource: source }) };
    } catch (err) {
      return handleErr(reply, err);
    }
  });

  for (const [action, status] of [
    ['build', 'BUILDING'],
    ['resume', 'BUILDING'],
    ['cancel', 'CANCELLED'],
    ['retry', 'QUEUED'],
  ] as const) {
    app.post(`/api/foundry/:id/${action}`, async (request, reply) => {
      const { id } = request.params as { id: string };
      try {
        return {
          build: await transitionFoundryBuild(ctx.pool, id, {
            status,
            bumpRound: action === 'build' || action === 'retry',
          }),
        };
      } catch (err) {
        return handleErr(reply, err);
      }
    });
  }

  app.get('/api/foundry/:id/reports', async (request, reply) => {
    const { id } = request.params as { id: string };
    const build = await getFoundryBuild(ctx.pool, id);
    if (!build) return reply.code(404).send({ error: 'BUILD_NOT_FOUND' });
    return { buildId: build.build_id, round: build.round, status: build.status, reports: build.reports };
  });

  app.get('/api/intakes/:id/waiters', async (request) => {
    const { id } = request.params as { id: string };
    return { waiters: await listIntakeWaiters(ctx.pool, id) };
  });

  app.post('/api/intakes/:id/waiters', async (request, reply) => {
    const { id } = request.params as { id: string };
    const parsed = z.object({
      buildId: z.string().uuid(),
      expectedCapability: z.record(z.string(), z.unknown()).default({}),
      requestRev: z.number().int().positive().optional(),
    }).safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({ error: 'INVALID_INPUT', issues: parsed.error.issues });
    const waiter = await attachCapabilityWaiter(ctx.pool, {
      intakeId: id,
      buildId: parsed.data.buildId,
      expectedCapability: parsed.data.expectedCapability,
      ...(parsed.data.requestRev !== undefined ? { requestRev: parsed.data.requestRev } : {}),
    });
    return reply.code(201).send({ waiter });
  });
}
