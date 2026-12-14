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
import { appendArchiveEvent } from '@ai-town/municipal-zones';
import type { TownServerContext } from '../context.js';
import { conveneWarRoomRound } from '../services/war-room-convener.js';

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
    // No scope at all: the 三视野 screen spans every scope, so serve the table.
    // Half a scope (`?scopeId=` alone) stays a 400 below — that is caller error.
    if (!q.scopeType && !q.scopeId) {
      return { horizons: await horizons.listHorizons(ctx.pool) };
    }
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

  /**
   * One round, argued by the seated agents.
   *
   * The route above takes the three views as input; this one produces them by
   * asking each participant for its own position, so a war room can actually
   * deliberate instead of waiting for someone outside to script it.
   */
  app.post('/api/war-room/:id/round/auto', async (request, reply) => {
    const { id } = request.params as { id: string };
    const result = await conveneWarRoomRound(
      {
        pool: ctx.pool,
        warRoom,
        modelRouter: ctx.modelRouter,
        scrubber: ctx.scrubber,
        publishVisual: (type, payload) => ctx.wsHub.publishVisual(type, payload),
      },
      id,
    );
    if (!result.ok) {
      return reply.code(result.reason === 'war room not found' ? 404 : 409).send({
        error: 'CONVENE_REJECTED',
        message: ctx.scrubber.scrub(result.reason ?? 'round rejected'),
      });
    }
    return reply.code(201).send({ ok: true, rounds: result.rounds, tokensUsed: result.tokensUsed });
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
    const exists = await warRoom.getWarRoom(ctx.pool, id);
    if (!exists) {
      return reply.code(404).send({ error: 'NOT_FOUND', message: 'War room not found' });
    }
    /*
     * Judge the round table's state BEFORE writing it (F11).
     *
     * The guard used to read the status the UPDATE had just produced, which was
     * self-defeating twice: an abort was committed and then answered 409, and a
     * table that had already been decided was silently re-decided.
     */
    if (exists.status === 'ABORTED') {
      return reply.code(409).send({
        error: 'WAR_ROOM_ABORTED',
        message: 'this round table was aborted; a closed table takes no further verdict',
      });
    }
    if (exists.status === 'RESOLVED') {
      return reply.code(409).send({
        error: 'WAR_ROOM_ALREADY_RESOLVED',
        message: 'this round table already has a resolution; a second verdict is refused',
      });
    }
    const session = await withTransaction(ctx.pool, (client) =>
      warRoom.resolveWarRoom(client, id, parsed.data.finalResolution, parsed.data.status),
    );

    // Spec 8.3 #6: a verdict is only useful if it leaves a trace. The cascade is
    // best-effort on purpose — the resolution itself is already committed, and a
    // failing archive write must not make the caller think the verdict was lost.
    /*
     * An abort records the abort and stops (F11).
     *
     * The archive/campaign/revisit chain ran for every resolve, so an ABORTED session
     * whose trigger already named a campaign left the goal alive — the live database
     * has exactly that pair. An abort creates no goal, no schedule and no revisit.
     */
    if (session.status === 'ABORTED') {
      ctx.wsHub.publishVisual('WAR_ROOM_ABORTED', {
        warRoomId: session.warRoomId,
        abortDetail: session.finalResolution,
      });
      const aborted: WarRoomAbortResult = { ok: true, aborted: true };
      return { session, cascade: aborted };
    }

    /*
     * One transaction for archive + campaign + link (F11).
     *
     * As three statements on the pool they could half-apply: the campaign row
     * inserted, then the war-room link failing, leaving a goal whose origin was never
     * recorded. The revisit alarm stays outside the transaction because it is a
     * separate service with its own id.
     */
    const cascade = await withTransaction(ctx.pool, (client) =>
      applyWarRoomCascade(ctx, client, session),
    ).catch((err: unknown) => ({
      ok: false as const,
      error: err instanceof Error ? err.message : 'cascade failed',
    }));

    return { session, cascade };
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

interface WarRoomCascadeResult {
  readonly ok: true;
  readonly dossierEventId: number;
  readonly campaignId: string | null;
  readonly revisitScheduleId: string | null;
  /** Present when the decree was archived but its follow-up alarm failed. */
  readonly revisitError?: string;
}

/** What an aborted round table produces: a record, and nothing downstream. */
interface WarRoomAbortResult {
  readonly ok: true;
  readonly aborted: true;
}

/**
 * Spec 8.3 #6 cascade: verdict -> archive case file -> campaign decree -> revisit alarm.
 *
 * Every step is additive and idempotent-ish by construction: the archive write is
 * append-only, the campaign is created only when the war room has none, and the
 * revisit alarm is a fresh schedule row per verdict.
 */
async function applyWarRoomCascade(
  ctx: TownServerContext,
  /** The transaction client: the three writes below must land together. */
  db: import('pg').PoolClient,
  session: {
    readonly warRoomId: string;
    readonly campaignId: string | null;
    readonly convenerAgentId: string;
    readonly topic: string;
    readonly status: string;
    readonly finalResolution: Record<string, unknown> | null;
    readonly tokensUsed: number;
  },
): Promise<WarRoomCascadeResult> {
  const resolutionText =
    session.finalResolution === null
      ? '(no resolution text)'
      : ctx.scrubber.scrub(JSON.stringify(session.finalResolution)).slice(0, 800);

  // 1) Five-level archive: the verdict becomes a level-5 original voucher under a
  //    "war room verdict" case file, so the ministry annals can be drilled down to it.
  const archived = await appendArchiveEvent(db as unknown as import('pg').Pool, {
    eventCategory: 'WAR_ROOM_VERDICT',
    sourceId: session.warRoomId,
    summaryText: `圆桌拍板 [${session.status}] ${session.topic}: ${resolutionText}`,
    payload: {
      warRoomId: session.warRoomId,
      convenerAgentId: session.convenerAgentId,
      status: session.status,
      finalResolution: session.finalResolution,
      tokensUsed: session.tokensUsed,
    },
    ministryKey: 'ministry:municipal',
    ministryTitle: '市政总署部委总志',
    zoneId: 'zone.citadel',
    zoneTitle: 'zone.citadel 区域分志',
    subjectRefId: `war-room:${session.warRoomId}`,
    subjectTitle: `圆桌战役 ${session.warRoomId.slice(0, 8)}`,
    dossierTitle: '圆桌拍板专项案卷',
  });

  // 2) Campaigns decree board: reuse the linked campaign when the war room already
  //    belongs to one, otherwise register the verdict as its own campaign.
  let campaignId = session.campaignId;
  if (campaignId === null) {
    const created = await db.query<{ campaign_id: string }>(
      `INSERT INTO campaigns (title, user_raw_goal, status, trigger_spec, outcome_metrics_json)
       VALUES ($1, $2, 'ACTIVE', $3::jsonb, $4::jsonb)
       RETURNING campaign_id`,
      [
        `圆桌法令 · ${session.topic.slice(0, 200)}`,
        resolutionText,
        JSON.stringify({ kind: 'WAR_ROOM_VERDICT', warRoomId: session.warRoomId }),
        JSON.stringify({ warRoomId: session.warRoomId, tokensUsed: session.tokensUsed }),
      ],
    );
    campaignId = created.rows[0]!.campaign_id;
    await db.query(
      `UPDATE war_room_sessions SET campaign_id = $2 WHERE war_room_id = $1`,
      [session.warRoomId, campaignId],
    );
  } else {
    await db.query(
      `UPDATE campaigns
       SET outcome_metrics_json = outcome_metrics_json || $2::jsonb,
           updated_at = NOW()
       WHERE campaign_id = $1`,
      [campaignId, JSON.stringify({ lastWarRoomVerdict: session.warRoomId })],
    );
  }

  // 3) Supervisor revisit alarm: one shot, a day out, so the town checks whether
  //    the decree actually worked instead of trusting the meeting.
  const ownerTz = String(
    await ctx.configStore.getValue('global.owner_timezone').catch(() => 'Asia/Shanghai'),
  );
  /*
   * The revisit alarm is reported, never silently dropped (F11).
   *
   * It used to be `.catch(() => null)`, so a decree that could not schedule its own
   * follow-up looked identical to one that did. The decree itself is still valid —
   * the alarm is a separate service — so the failure travels with the result.
   */
  let revisit: { scheduleId: string } | null = null;
  let revisitError: string | undefined;
  try {
    revisit = await ctx.chrono.createSchedule(ctx.pool, {
      scheduleKind: 'AI_SELF_TIMER',
      creatorAgentId: session.convenerAgentId,
      targetAgentId: session.convenerAgentId,
      zoneId: 'zone.citadel',
      triggerMode: 'DELAY_ONCE',
      delayMinutes: 24 * 60,
      wakeReason: `圆桌法令回访：${session.topic.slice(0, 120)}`,
      maxRuns: 1,
      perRunTokenBudget: 20_000,
      timeZone: ownerTz,
    });
  } catch (err) {
    revisitError = err instanceof Error ? err.message : 'revisit schedule failed';
    ctx.wsHub.publishAlert('TOAST_ERROR', {
      reason: `圆桌法令已归档，但回访排班失败: ${revisitError}`.slice(0, 240),
      warRoomId: session.warRoomId,
    });
  }

  ctx.wsHub.publishVisual('WAR_ROOM_RESOLVED', {
    warRoomId: session.warRoomId,
    status: session.status,
    campaignId,
    dossierEventId: archived.event.eventId,
  });

  return {
    ok: true,
    dossierEventId: archived.event.eventId,
    campaignId,
    revisitScheduleId: revisit?.scheduleId ?? null,
    ...(revisitError === undefined ? {} : { revisitError }),
  };
}
}
