/**
 * Strategy plane: three-horizon rolling plans, wartime round tables, and tidal
 * clones.
 *
 * Handlers are thin: validate input, call the kernel service, return the record.
 * Signatures follow the services exactly — the kernel owns the rules.
 */
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import {
  StrategicHorizonService,
  TidalCloneService,
  WarRoomService,
  withTransaction,
} from '@ai-town/kernel-core';
import type { TownServerContext } from '../context.js';

const ScopeTypeSchema = z.enum(['GLOBAL_TOWN', 'MINISTRY', 'ZONE']);
const BranchSchema = z.enum(['success', 'blocked']);

const RollHorizonsSchema = z.object({
  scopeType: ScopeTypeSchema,
  scopeId: z.string().min(1).max(64),
  ownerAgentId: z.string().min(1).max(64),
  h1Current: z.record(z.string(), z.unknown()).optional(),
  h2NextReady: z.record(z.string(), z.unknown()).optional(),
  h3LongTerm: z.record(z.string(), z.unknown()).optional(),
  lastScoutBrief: z.string().max(4000).nullable().optional(),
});

const PromoteSchema = z.object({
  scopeType: ScopeTypeSchema,
  scopeId: z.string().min(1).max(64),
  branch: BranchSchema.default('success'),
  nextH2: z.record(z.string(), z.unknown()).optional(),
});

const OpenWarRoomSchema = z.object({
  convenerAgentId: z.string().min(1).max(64),
  participantIds: z.array(z.string().min(1).max(64)).min(2).max(4),
  topic: z.string().min(1).max(2000),
  campaignId: z.string().uuid().nullable().optional(),
});

/** One round gathers all three perspectives at once, per the service contract. */
const RoundSchema = z.object({
  pioneerView: z.string().min(1).max(4000),
  pragmatistView: z.string().min(1).max(4000),
  criticView: z.string().min(1).max(4000),
  synthesis: z.string().max(4000).optional(),
  tokensUsed: z.number().int().min(0).optional(),
});

const ResolveSchema = z.object({
  finalResolution: z.record(z.string(), z.unknown()),
  status: z.enum(['RESOLVED', 'ABORTED']).default('RESOLVED'),
});

const CloneSchema = z.object({
  count: z.number().int().min(1).max(10),
  taskId: z.string().uuid().nullable().optional(),
  targetZoneId: z.string().min(1).max(64).nullable().optional(),
});

export function registerStrategyRoutes(app: FastifyInstance, ctx: TownServerContext): void {
  const horizons = new StrategicHorizonService();
  const warRoom = new WarRoomService();
  const clones = new TidalCloneService();

  // ---- three-horizon rolling strategy ------------------------------------
  app.get('/api/strategy/horizons', async (request, reply) => {
    const q = request.query as { scopeType?: string; scopeId?: string };
    const parsedType = ScopeTypeSchema.safeParse(q.scopeType);
    if (!parsedType.success || !q.scopeId) {
      return reply.code(400).send({ error: 'INVALID_INPUT' });
    }
    const record = await horizons.getHorizons(ctx.pool, parsedType.data, q.scopeId);
    return { horizons: record };
  });

  app.post('/api/strategy/horizons/roll', async (request, reply) => {
    const parsed = RollHorizonsSchema.safeParse(request.body);
    if (!parsed.success) {
      return reply.code(400).send({ error: 'INVALID_INPUT', issues: parsed.error.issues });
    }
    const record = await horizons.rollHorizons(ctx.pool, {
      scopeType: parsed.data.scopeType,
      scopeId: parsed.data.scopeId,
      ownerAgentId: parsed.data.ownerAgentId,
      h1Current: parsed.data.h1Current,
      h2NextReady: parsed.data.h2NextReady,
      h3LongTerm: parsed.data.h3LongTerm,
      lastScoutBrief: parsed.data.lastScoutBrief ?? null,
    });
    ctx.wsHub.publishVisual('AGENT_STATE_CHANGED', {
      zoneId: parsed.data.scopeId,
      lifecycleState: 'IDLE',
      horizonsRolled: record.rollCount,
    });
    return reply.code(201).send({ horizons: record });
  });

  app.post('/api/strategy/horizons/promote', async (request, reply) => {
    const parsed = PromoteSchema.safeParse(request.body);
    if (!parsed.success) {
      return reply.code(400).send({ error: 'INVALID_INPUT', issues: parsed.error.issues });
    }
    const result = await horizons.promoteH2ToH1(
      ctx.pool,
      parsed.data.scopeType,
      parsed.data.scopeId,
      parsed.data.branch,
      parsed.data.nextH2,
    );
    return { result };
  });

  // ---- war room ----------------------------------------------------------
  app.get('/api/war-room/:id', async (request, reply) => {
    const { id } = request.params as { id: string };
    const session = await warRoom.getWarRoom(ctx.pool, id);
    if (!session) return reply.code(404).send({ error: 'NOT_FOUND' });
    return { session };
  });

  app.post('/api/war-room', async (request, reply) => {
    const parsed = OpenWarRoomSchema.safeParse(request.body);
    if (!parsed.success) {
      return reply.code(400).send({ error: 'INVALID_INPUT', issues: parsed.error.issues });
    }
    try {
      const session = await withTransaction(ctx.pool, (client) =>
        warRoom.openWarRoom(client, {
          convenerAgentId: parsed.data.convenerAgentId,
          participantIds: parsed.data.participantIds,
          topic: ctx.scrubber.scrub(parsed.data.topic),
          campaignId: parsed.data.campaignId ?? null,
        }),
      );
      ctx.wsHub.publishVisual('WAR_ROOM_BUBBLE', {
        warRoomId: session.warRoomId,
        topic: parsed.data.topic,
        participants: parsed.data.participantIds,
      });
      return reply.code(201).send({ session });
    } catch (err) {
      const message = err instanceof Error ? err.message : 'war room rejected';
      // Participant count is a hard 2..4 rule, so this is a client error.
      return reply.code(409).send({ error: 'WAR_ROOM_REJECTED', message });
    }
  });

  app.post('/api/war-room/:id/round', async (request, reply) => {
    const { id } = request.params as { id: string };
    const parsed = RoundSchema.safeParse(request.body);
    if (!parsed.success) {
      return reply.code(400).send({ error: 'INVALID_INPUT', issues: parsed.error.issues });
    }
    try {
      const session = await withTransaction(ctx.pool, (client) =>
        warRoom.appendRound(client, id, {
          pioneerView: ctx.scrubber.scrub(parsed.data.pioneerView),
          pragmatistView: ctx.scrubber.scrub(parsed.data.pragmatistView),
          criticView: ctx.scrubber.scrub(parsed.data.criticView),
          synthesis: parsed.data.synthesis,
          tokensUsed: parsed.data.tokensUsed,
        }),
      );
      return { session };
    } catch (err) {
      const message = err instanceof Error ? err.message : 'round rejected';
      // The 3-round cap is a hard rule, so surface it as a client error.
      return reply.code(409).send({ error: 'ROUND_REJECTED', message });
    }
  });

  app.post('/api/war-room/:id/resolve', async (request, reply) => {
    const { id } = request.params as { id: string };
    const parsed = ResolveSchema.safeParse(request.body);
    if (!parsed.success) {
      return reply.code(400).send({ error: 'INVALID_INPUT', issues: parsed.error.issues });
    }
    const session = await withTransaction(ctx.pool, (client) =>
      warRoom.resolveWarRoom(client, id, parsed.data.finalResolution, parsed.data.status),
    );
    return { session };
  });

  // ---- tidal clones ------------------------------------------------------
  app.post('/api/agents/:id/clones', async (request, reply) => {
    const { id } = request.params as { id: string };
    const parsed = CloneSchema.safeParse(request.body);
    if (!parsed.success) {
      return reply.code(400).send({ error: 'INVALID_INPUT', issues: parsed.error.issues });
    }
    try {
      const spawned = await withTransaction(ctx.pool, (client) =>
        clones.spawnClones(client, {
          templateAgentId: id,
          count: parsed.data.count,
          targetZoneId: parsed.data.targetZoneId ?? null,
          taskId: parsed.data.taskId ?? null,
        }),
      );
      return reply.code(201).send({ spawned });
    } catch (err) {
      const message = err instanceof Error ? err.message : 'clone rejected';
      // The 10-clone ceiling is a hard rule.
      return reply.code(409).send({ error: 'CLONE_REJECTED', message });
    }
  });
}
