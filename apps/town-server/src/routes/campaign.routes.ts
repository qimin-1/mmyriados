/**
 * Campaign, run and duty-list routes (V7.2 §16: /campaigns, /runs, /expected-runs).
 *
 * These are the routes the 星湾 console calls for its goal pages: list, inspect,
 * publish a plan, pause/resume/review/finish/cancel, run now, and look at runs. The
 * handlers stay thin — every rule lives in `campaign-service` / `workflow-runner` /
 * `expected-runs`, which is also what the tests exercise directly.
 */
import type { FastifyInstance, FastifyReply } from 'fastify';
import { z } from 'zod';
import type { TownServerContext } from '../context.js';
import {
  CAMPAIGN_ACTIONS,
  CampaignError,
  campaignReadiness,
  createCampaign,
  getCampaign,
  listCampaignRuns,
  listCampaignTasks,
  listCampaigns,
  publishPlan,
  transitionCampaign,
} from '../services/campaign-service.js';
import {
  listExpectedRuns,
  recoverExpectedRun,
  syncExpectedRuns,
} from '../services/expected-runs.js';
import {
  cancelCampaignMerge,
  mergeCampaigns,
  previewCampaignMerge,
  startCampaign,
  validateCampaignPlanGraph,
} from '../services/campaign-actions-service.js';
import {
  cancelRun,
  listRunNodes,
  listRunOutcomes,
  listRuns,
  pauseRun,
  resumeRun,
} from '../services/workflow-run-controls.js';
import { eventQueueDispatch, startRun, syncRun, type DispatchPort } from '../services/workflow-runner.js';

const CreateCampaignSchema = z.object({
  title: z.string().trim().min(1).max(256),
  userRawGoal: z.string().trim().min(1).max(4000),
  ownerAgentId: z.string().trim().min(1).max(64),
  deputyId: z.string().trim().min(1).max(64).nullable().optional(),
  scope: z.record(z.string(), z.unknown()).optional(),
  triggerSpec: z.record(z.string(), z.unknown()).optional(),
  outcomeMetrics: z.record(z.string(), z.unknown()).optional(),
  dailyTokenBudget: z.number().int().positive().optional(),
  reviewAt: z.string().datetime().nullable().optional(),
  deadline: z.string().datetime().nullable().optional(),
  stopRule: z.record(z.string(), z.unknown()).optional(),
  notification: z.record(z.string(), z.unknown()).optional(),
  overlapPolicy: z.enum(['QUEUE', 'LATEST', 'MERGE', 'PARALLEL']).optional(),
  inputPolicy: z.record(z.string(), z.unknown()).optional(),
  deliveryPolicy: z.record(z.string(), z.unknown()).optional(),
});

const PlanSchema = z.object({
  // The graph is validated by the compiler, which reports per-node issues; a shallow
  // Zod shape here would only duplicate that logic badly.
  graph: z.unknown(),
  publishedBy: z.string().trim().max(64).optional(),
});

const ActionSchema = z.object({
  reason: z.string().max(2000).optional(),
  expectedVersion: z.number().int().positive().optional(),
});

const RunNowSchema = z.object({
  periodKey: z.string().trim().max(64).optional(),
});

function sendError(reply: FastifyReply, err: unknown): FastifyReply {
  if (err instanceof CampaignError) {
    return reply.code(err.status).send({
      error: err.code,
      message: err.message,
      ...(err.detail === undefined ? {} : { issues: err.detail }),
    });
  }
  throw err;
}

export function registerCampaignRoutes(app: FastifyInstance, ctx: TownServerContext): void {
  /**
   * Tasks created by a run are dispatched through the same event queue as every other
   * task. A task with no owner is left QUEUED on purpose: the readiness check reports
   * "no owner", so the honest state is queued, not dispatched to nobody.
   */
  const dispatch: DispatchPort = eventQueueDispatch(ctx.eventQueue);

  // ---- campaigns ---------------------------------------------------------
  app.get('/api/campaigns', async (request) => {
    const q = request.query as { status?: string; limit?: string };
    const campaigns = await listCampaigns(ctx.pool, {
      ...(q.status ? { status: q.status } : {}),
      ...(q.limit ? { limit: Number(q.limit) } : {}),
    });
    return { campaigns };
  });

  app.post('/api/campaigns', async (request, reply) => {
    const parsed = CreateCampaignSchema.safeParse(request.body);
    if (!parsed.success) {
      return reply.code(400).send({ error: 'INVALID_INPUT', issues: parsed.error.issues });
    }
    const input = parsed.data;
    try {
      const campaign = await createCampaign(ctx.pool, {
        title: input.title,
        userRawGoal: ctx.scrubber.scrub(input.userRawGoal),
        ownerAgentId: input.ownerAgentId,
        deputyId: input.deputyId ?? null,
        ...(input.scope ? { scope: input.scope } : {}),
        ...(input.triggerSpec ? { triggerSpec: input.triggerSpec } : {}),
        ...(input.outcomeMetrics ? { outcomeMetrics: input.outcomeMetrics } : {}),
        ...(input.dailyTokenBudget ? { dailyTokenBudget: input.dailyTokenBudget } : {}),
        ...(input.reviewAt !== undefined
          ? { reviewAt: input.reviewAt === null ? null : new Date(input.reviewAt) }
          : {}),
        ...(input.deadline !== undefined
          ? { deadline: input.deadline === null ? null : new Date(input.deadline) }
          : {}),
        ...(input.stopRule ? { stopRule: input.stopRule } : {}),
        ...(input.notification ? { notification: input.notification } : {}),
        ...(input.overlapPolicy ? { overlapPolicy: input.overlapPolicy } : {}),
        ...(input.inputPolicy ? { inputPolicy: input.inputPolicy } : {}),
        ...(input.deliveryPolicy ? { deliveryPolicy: input.deliveryPolicy } : {}),
      });
      ctx.wsHub.publishVisual('CAMPAIGN_CREATED', {
        campaignId: campaign.campaign_id,
        title: campaign.title,
        status: campaign.status,
      });
      return reply.code(201).send({ campaign });
    } catch (err) {
      return sendError(reply, err);
    }
  });

  app.get('/api/campaigns/:id', async (request, reply) => {
    const { id } = request.params as { id: string };
    const found = await getCampaign(ctx.pool, id);
    if (!found) return reply.code(404).send({ error: 'NOT_FOUND' });
    return found;
  });

  app.get('/api/campaigns/:id/readiness', async (request, reply) => {
    const { id } = request.params as { id: string };
    const readiness = await campaignReadiness(ctx.pool, id);
    if (!readiness) return reply.code(404).send({ error: 'NOT_FOUND' });
    return { readiness };
  });

  app.get('/api/campaigns/:id/runs', async (request) => {
    const { id } = request.params as { id: string };
    const q = request.query as { limit?: string };
    const runs = await listCampaignRuns(ctx.pool, id, Number(q.limit ?? 50) || 50);
    return { runs };
  });

  app.get('/api/campaigns/:id/tasks', async (request) => {
    const { id } = request.params as { id: string };
    const q = request.query as { limit?: string };
    const tasks = await listCampaignTasks(ctx.pool, id, Number(q.limit ?? 100) || 100);
    return { tasks };
  });


  app.post('/api/campaigns/:id/validate', async (request, reply) => {
    const parsed = PlanSchema.safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({ error: 'INVALID_INPUT', issues: parsed.error.issues });
    const check = validateCampaignPlanGraph(parsed.data.graph);
    if (!check.ok) return reply.code(422).send({ ok: false, issues: check.issues });
    return { ok: true, order: check.plan.order, depth: check.plan.depth, ends: check.plan.ends };
  });

  app.post('/api/campaigns/:id/publish-plan', async (request, reply) => {
    const { id } = request.params as { id: string };
    const parsed = PlanSchema.safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({ error: 'INVALID_INPUT', issues: parsed.error.issues });
    try {
      const result = await publishPlan(ctx.pool, id, parsed.data.graph, parsed.data.publishedBy ?? 'owner');
      return reply.code(201).send(result);
    } catch (err) {
      return sendError(reply, err);
    }
  });

  app.post('/api/campaigns/:id/start', async (request, reply) => {
    const { id } = request.params as { id: string };
    const parsed = ActionSchema.safeParse(request.body ?? {});
    if (!parsed.success) return reply.code(400).send({ error: 'INVALID_INPUT', issues: parsed.error.issues });
    try {
      const campaign = await startCampaign(ctx.pool, id, parsed.data.expectedVersion);
      return { campaign };
    } catch (err) {
      return sendError(reply, err);
    }
  });

  app.post('/api/campaigns/:id/merge-preview', async (request, reply) => {
    const { id } = request.params as { id: string };
    const parsed = z.object({ sourceCampaignId: z.string().uuid() }).safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({ error: 'INVALID_INPUT', issues: parsed.error.issues });
    try {
      return await previewCampaignMerge(ctx.pool, id, parsed.data.sourceCampaignId);
    } catch (err) {
      return sendError(reply, err);
    }
  });

  app.post('/api/campaigns/:id/merge', async (request, reply) => {
    const { id } = request.params as { id: string };
    const parsed = z.object({
      sourceCampaignId: z.string().uuid(),
      previewDigest: z.string().optional(),
      expectedVersion: z.number().int().positive().optional(),
    }).safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({ error: 'INVALID_INPUT', issues: parsed.error.issues });
    try {
      return await mergeCampaigns(ctx.pool, id, {
        sourceCampaignId: parsed.data.sourceCampaignId,
        ...(parsed.data.previewDigest !== undefined ? { previewDigest: parsed.data.previewDigest } : {}),
        ...(parsed.data.expectedVersion !== undefined ? { expectedVersion: parsed.data.expectedVersion } : {}),
      });
    } catch (err) {
      return sendError(reply, err);
    }
  });

  app.post('/api/campaigns/:id/cancel-merge', async (request, reply) => {
    const { id } = request.params as { id: string };
    try {
      return await cancelCampaignMerge(ctx.pool, id);
    } catch (err) {
      return sendError(reply, err);
    }
  });

  app.post('/api/campaigns/:id/plan', async (request, reply) => {
    const { id } = request.params as { id: string };
    const parsed = PlanSchema.safeParse(request.body);
    if (!parsed.success) {
      return reply.code(400).send({ error: 'INVALID_INPUT', issues: parsed.error.issues });
    }
    try {
      const result = await publishPlan(
        ctx.pool,
        id,
        parsed.data.graph,
        parsed.data.publishedBy ?? 'owner',
      );
      ctx.wsHub.publishVisual('CAMPAIGN_PLAN_PUBLISHED', {
        campaignId: id,
        planVersion: result.planVersion,
        status: result.campaign.status,
      });
      return reply.code(201).send(result);
    } catch (err) {
      return sendError(reply, err);
    }
  });

  for (const action of CAMPAIGN_ACTIONS) {
    app.post(`/api/campaigns/:id/${action}`, async (request, reply) => {
      const { id } = request.params as { id: string };
      const parsed = ActionSchema.safeParse(request.body ?? {});
      if (!parsed.success) {
        return reply.code(400).send({ error: 'INVALID_INPUT', issues: parsed.error.issues });
      }
      try {
        const campaign = await transitionCampaign(ctx.pool, id, action, {
          ...(parsed.data.reason === undefined ? {} : { reason: parsed.data.reason }),
          ...(parsed.data.expectedVersion === undefined
            ? {}
            : { expectedVersion: parsed.data.expectedVersion }),
        });
        ctx.wsHub.publishVisual('CAMPAIGN_STATE_CHANGED', {
          campaignId: id,
          action,
          status: campaign.status,
        });
        return { campaign };
      } catch (err) {
        return sendError(reply, err);
      }
    });
  }

  app.post('/api/campaigns/:id/run-now', async (request, reply) => {
    const { id } = request.params as { id: string };
    const parsed = RunNowSchema.safeParse(request.body ?? {});
    if (!parsed.success) {
      return reply.code(400).send({ error: 'INVALID_INPUT', issues: parsed.error.issues });
    }
    try {
      const started = await startRun(
        {
          pool: ctx.pool,
          dispatch,
          publishVisual: (type, payload) => ctx.wsHub.publishVisual(type, payload),
        },
        {
          campaignId: id,
          triggerSource: 'MANUAL',
          ...(parsed.data.periodKey ? { periodKey: parsed.data.periodKey } : {}),
        },
      );
      return reply.code(started.created ? 201 : 200).send({ started });
    } catch (err) {
      return sendError(reply, err);
    }
  });

  // ---- runs --------------------------------------------------------------
  app.get('/api/runs', async (request) => {
    const q = request.query as { campaignId?: string; status?: string; limit?: string };
    return {
      runs: await listRuns(ctx.pool, {
        ...(q.campaignId ? { campaignId: q.campaignId } : {}),
        ...(q.status ? { status: q.status } : {}),
        ...(q.limit ? { limit: Number(q.limit) } : {}),
      }),
    };
  });

  app.get('/api/runs/:id', async (request, reply) => {
    const { id } = request.params as { id: string };
    const result = await syncRun({ pool: ctx.pool, dispatch }, id);
    if (!result) return reply.code(404).send({ error: 'NOT_FOUND' });
    return result;
  });


  app.post('/api/runs/:id/pause', async (request, reply) => {
    const { id } = request.params as { id: string };
    const body = (request.body ?? {}) as { reason?: string };
    try {
      return { run: await pauseRun(ctx.pool, id, body.reason) };
    } catch (err) {
      return sendError(reply, err);
    }
  });

  app.post('/api/runs/:id/resume', async (request, reply) => {
    const { id } = request.params as { id: string };
    try {
      return await resumeRun({ pool: ctx.pool, dispatch }, id);
    } catch (err) {
      return sendError(reply, err);
    }
  });

  app.post('/api/runs/:id/cancel', async (request, reply) => {
    const { id } = request.params as { id: string };
    const body = (request.body ?? {}) as { reason?: string };
    try {
      return { run: await cancelRun(ctx.pool, id, body.reason) };
    } catch (err) {
      return sendError(reply, err);
    }
  });

  app.get('/api/runs/:id/nodes', async (request) => {
    const { id } = request.params as { id: string };
    return { nodes: await listRunNodes(ctx.pool, id) };
  });

  app.get('/api/runs/:id/outcomes', async (request, reply) => {
    const { id } = request.params as { id: string };
    try {
      return await listRunOutcomes(ctx.pool, id);
    } catch (err) {
      return sendError(reply, err);
    }
  });

  // ---- expected runs (duty list) -----------------------------------------
  app.get('/api/expected-runs', async (request) => {
    const q = request.query as { status?: string; campaignId?: string; limit?: string };
    const expected = await listExpectedRuns(ctx.pool, {
      ...(q.status ? { status: q.status } : {}),
      ...(q.campaignId ? { campaignId: q.campaignId } : {}),
      ...(q.limit ? { limit: Number(q.limit) } : {}),
    });
    return { expected };
  });

  app.post('/api/expected-runs/sync', async () => {
    const ownerTz = String(
      await ctx.configStore.getValue('global.owner_timezone').catch(() => 'Asia/Shanghai'),
    );
    const result = await syncExpectedRuns(ctx.pool, { ownerTimezone: ownerTz });
    return { ok: true, ...result };
  });

  app.post('/api/expected-runs/:id/recover', async (request, reply) => {
    const { id } = request.params as { id: string };
    try {
      const result = await recoverExpectedRun(
        {
          pool: ctx.pool,
          dispatch,
          publishVisual: (type, payload) => ctx.wsHub.publishVisual(type, payload),
        },
        id,
      );
      return reply.code(201).send({ ok: true, ...result });
    } catch (err) {
      return sendError(reply, err);
    }
  });
}
