/**
 * Intake and decision-item routes (V7.2 §16: /intakes, /decision-items).
 *
 * Thin handlers over `intake-service` and `decision-service`. The one thing they add
 * is the error mapping: both services raise typed errors that carry the HTTP status,
 * so the console sees `INTAKE_STATE_CONFLICT` or `DECISION_EXPIRED` instead of a 500.
 */
import type { FastifyInstance, FastifyReply } from 'fastify';
import { z } from 'zod';
import type { TownServerContext } from '../context.js';
import {
  DecisionError,
  checkAndOpen,
  closeDecision,
  createDecisionItem,
  getDecisionItem,
  listDecisionItems,
  snoozeDecision,
  withdrawDecision,
} from '../services/decision-service.js';
import {
  IntakeError,
  createIntake,
  getIntake,
  listIntakes,
  transitionIntake,
  type IntakeSourceKind,
} from '../services/intake-service.js';

const CreateIntakeSchema = z.object({
  sourceKey: z.string().trim().min(1).max(200),
  sourceKind: z.enum(['OWNER_CHAT', 'API', 'SCHEDULE', 'EDGE', 'WAR_ROOM']),
  rawRequest: z.string().trim().min(1).max(8000),
  sourceRef: z.record(z.string(), z.unknown()).optional(),
  normalizedRequest: z.record(z.string(), z.unknown()).optional(),
  ownerRef: z.string().trim().max(64).nullable().optional(),
  parentIntakeId: z.string().uuid().nullable().optional(),
  nodeKey: z.string().trim().max(64).nullable().optional(),
  slotKey: z.string().trim().max(64).nullable().optional(),
  nextReviewAt: z.string().datetime().nullable().optional(),
});

const ClarifySchema = z.object({ questions: z.array(z.string().trim().min(1).max(500)).min(1).max(20) });
const AnswerSchema = z.object({ answers: z.record(z.string(), z.unknown()) });
const WaitingSchema = z.object({
  kind: z.enum(['CAPABILITY', 'AUTH']),
  blocker: z.record(z.string(), z.unknown()).optional(),
});
const BindSchema = z.object({
  campaignId: z.string().uuid().optional(),
  taskId: z.string().uuid().optional(),
});
const ReasonSchema = z.object({ reason: z.string().max(2000).optional() });

const CreateDecisionSchema = z.object({
  sourceKey: z.string().trim().min(1).max(200),
  purpose: z.string().trim().min(1).max(2000),
  subjectRef: z.record(z.string(), z.unknown()).optional(),
  sourceRef: z.record(z.string(), z.unknown()).optional(),
  responsibleRef: z.string().trim().max(64).nullable().optional(),
  proposedAction: z
    .object({
      agentId: z.string().trim().max(64).optional(),
      zoneId: z.string().trim().max(64).optional(),
      riskCategory: z.string().trim().max(32).optional(),
      actionSummary: z.string().trim().max(2000).optional(),
      callArgs: z.record(z.string(), z.unknown()).optional(),
    })
    .optional(),
  businessDeadline: z.string().datetime().nullable().optional(),
  nextReminderAt: z.string().datetime().nullable().optional(),
});

const CheckSchema = z.object({ ttlMinutes: z.number().int().min(1).max(7 * 24 * 60).optional() });
const SnoozeSchema = z.object({ minutes: z.number().int().min(5).max(7 * 24 * 60) });

function sendServiceError(reply: FastifyReply, err: unknown): FastifyReply {
  if (err instanceof IntakeError || err instanceof DecisionError) {
    return reply.code(err.status).send({
      error: err.code,
      message: err.message,
      ...(err.detail === undefined ? {} : { issues: err.detail }),
    });
  }
  throw err;
}

export function registerIntakeRoutes(app: FastifyInstance, ctx: TownServerContext): void {
  // ---- intakes -----------------------------------------------------------
  app.get('/api/intakes', async (request) => {
    const q = request.query as { status?: string; limit?: string };
    const intakes = await listIntakes(ctx.pool, {
      ...(q.status ? { status: q.status } : {}),
      ...(q.limit ? { limit: Number(q.limit) } : {}),
    });
    return { intakes };
  });

  app.post('/api/intakes', async (request, reply) => {
    const parsed = CreateIntakeSchema.safeParse(request.body);
    if (!parsed.success) {
      return reply.code(400).send({ error: 'INVALID_INPUT', issues: parsed.error.issues });
    }
    const input = parsed.data;
    try {
      const result = await createIntake(ctx.pool, {
        sourceKey: input.sourceKey,
        sourceKind: input.sourceKind as IntakeSourceKind,
        rawRequest: ctx.scrubber.scrub(input.rawRequest),
        ...(input.sourceRef ? { sourceRef: input.sourceRef } : {}),
        ...(input.normalizedRequest ? { normalizedRequest: input.normalizedRequest } : {}),
        ownerRef: input.ownerRef ?? null,
        parentIntakeId: input.parentIntakeId ?? null,
        nodeKey: input.nodeKey ?? null,
        slotKey: input.slotKey ?? null,
        ...(input.nextReviewAt !== undefined
          ? { nextReviewAt: input.nextReviewAt === null ? null : new Date(input.nextReviewAt) }
          : {}),
      });
      ctx.wsHub.publishVisual('INTAKE_RECEIVED', {
        intakeId: result.intake.intake_id,
        status: result.intake.status,
        created: result.created,
      });
      return reply.code(result.created ? 201 : 200).send(result);
    } catch (err) {
      return sendServiceError(reply, err);
    }
  });

  app.get('/api/intakes/:id', async (request, reply) => {
    const { id } = request.params as { id: string };
    const intake = await getIntake(ctx.pool, id);
    if (!intake) return reply.code(404).send({ error: 'NOT_FOUND' });
    return { intake };
  });

  app.post('/api/intakes/:id/clarify', async (request, reply) => {
    const { id } = request.params as { id: string };
    const parsed = ClarifySchema.safeParse(request.body);
    if (!parsed.success) {
      return reply.code(400).send({ error: 'INVALID_INPUT', issues: parsed.error.issues });
    }
    try {
      const intake = await transitionIntake(ctx.pool, id, 'clarify', {
        questions: parsed.data.questions.map((question) => ctx.scrubber.scrub(question)),
      });
      return { intake };
    } catch (err) {
      return sendServiceError(reply, err);
    }
  });

  app.post('/api/intakes/:id/answer', async (request, reply) => {
    const { id } = request.params as { id: string };
    const parsed = AnswerSchema.safeParse(request.body);
    if (!parsed.success) {
      return reply.code(400).send({ error: 'INVALID_INPUT', issues: parsed.error.issues });
    }
    try {
      const intake = await transitionIntake(ctx.pool, id, 'answer', {
        answers: parsed.data.answers,
      });
      return { intake };
    } catch (err) {
      return sendServiceError(reply, err);
    }
  });

  app.post('/api/intakes/:id/waiting', async (request, reply) => {
    const { id } = request.params as { id: string };
    const parsed = WaitingSchema.safeParse(request.body);
    if (!parsed.success) {
      return reply.code(400).send({ error: 'INVALID_INPUT', issues: parsed.error.issues });
    }
    try {
      const intake = await transitionIntake(ctx.pool, id, 'waiting', {
        waitKind: parsed.data.kind,
        ...(parsed.data.blocker ? { blocker: parsed.data.blocker } : {}),
      });
      return { intake };
    } catch (err) {
      return sendServiceError(reply, err);
    }
  });

  app.post('/api/intakes/:id/cancel', async (request, reply) => {
    const { id } = request.params as { id: string };
    const parsed = ReasonSchema.safeParse(request.body ?? {});
    if (!parsed.success) {
      return reply.code(400).send({ error: 'INVALID_INPUT', issues: parsed.error.issues });
    }
    try {
      const intake = await transitionIntake(ctx.pool, id, 'cancel', {
        ...(parsed.data.reason === undefined ? {} : { reason: parsed.data.reason }),
      });
      return { intake };
    } catch (err) {
      return sendServiceError(reply, err);
    }
  });

  app.post('/api/intakes/:id/bind', async (request, reply) => {
    const { id } = request.params as { id: string };
    const parsed = BindSchema.safeParse(request.body);
    if (!parsed.success) {
      return reply.code(400).send({ error: 'INVALID_INPUT', issues: parsed.error.issues });
    }
    try {
      const intake = await transitionIntake(ctx.pool, id, 'bind', {
        ...(parsed.data.campaignId ? { campaignId: parsed.data.campaignId } : {}),
        ...(parsed.data.taskId ? { taskId: parsed.data.taskId } : {}),
      });
      ctx.wsHub.publishVisual('INTAKE_BOUND', {
        intakeId: intake.intake_id,
        campaignId: intake.campaign_id,
        taskId: intake.task_id,
      });
      return { intake };
    } catch (err) {
      return sendServiceError(reply, err);
    }
  });

  app.post('/api/intakes/:id/recheck', async (request, reply) => {
    const { id } = request.params as { id: string };
    try {
      const intake = await transitionIntake(ctx.pool, id, 'recheck');
      return { intake };
    } catch (err) {
      return sendServiceError(reply, err);
    }
  });

  // ---- decision items ----------------------------------------------------
  app.get('/api/decision-items', async (request) => {
    const q = request.query as { status?: string; limit?: string };
    const decisions = await listDecisionItems(ctx.pool, {
      ...(q.status ? { status: q.status } : {}),
      ...(q.limit ? { limit: Number(q.limit) } : {}),
    });
    return { decisions };
  });

  app.post('/api/decision-items', async (request, reply) => {
    const parsed = CreateDecisionSchema.safeParse(request.body);
    if (!parsed.success) {
      return reply.code(400).send({ error: 'INVALID_INPUT', issues: parsed.error.issues });
    }
    const input = parsed.data;
    try {
      const result = await createDecisionItem(ctx.pool, {
        sourceKey: input.sourceKey,
        purpose: ctx.scrubber.scrub(input.purpose),
        ...(input.subjectRef ? { subjectRef: input.subjectRef } : {}),
        ...(input.sourceRef ? { sourceRef: input.sourceRef } : {}),
        responsibleRef: input.responsibleRef ?? null,
        ...(input.proposedAction ? { proposedAction: input.proposedAction } : {}),
        ...(input.businessDeadline !== undefined
          ? {
              businessDeadline:
                input.businessDeadline === null ? null : new Date(input.businessDeadline),
            }
          : {}),
        ...(input.nextReminderAt !== undefined
          ? { nextReminderAt: input.nextReminderAt === null ? null : new Date(input.nextReminderAt) }
          : {}),
      });
      return reply.code(result.created ? 201 : 200).send(result);
    } catch (err) {
      return sendServiceError(reply, err);
    }
  });

  app.get('/api/decision-items/:id', async (request, reply) => {
    const { id } = request.params as { id: string };
    const decision = await getDecisionItem(ctx.pool, id);
    if (!decision) return reply.code(404).send({ error: 'NOT_FOUND' });
    return { decision };
  });

  app.post('/api/decision-items/:id/check', async (request, reply) => {
    const { id } = request.params as { id: string };
    const parsed = CheckSchema.safeParse(request.body ?? {});
    if (!parsed.success) {
      return reply.code(400).send({ error: 'INVALID_INPUT', issues: parsed.error.issues });
    }
    try {
      const result = await checkAndOpen(ctx.pool, id, {
        ...(parsed.data.ttlMinutes === undefined ? {} : { ttlMinutes: parsed.data.ttlMinutes }),
      });
      if (!result.ok) {
        return reply.code(409).send({
          error: result.code,
          message: result.message,
          decision: result.decision,
        });
      }
      ctx.wsHub.publishVisual('DECISION_APPROVAL_OPENED', {
        decisionId: id,
        approvalId: result.approvalId,
      });
      return reply.code(201).send(result);
    } catch (err) {
      return sendServiceError(reply, err);
    }
  });

  app.post('/api/decision-items/:id/snooze', async (request, reply) => {
    const { id } = request.params as { id: string };
    const parsed = SnoozeSchema.safeParse(request.body);
    if (!parsed.success) {
      return reply.code(400).send({ error: 'INVALID_INPUT', issues: parsed.error.issues });
    }
    try {
      const decision = await snoozeDecision(ctx.pool, id, parsed.data.minutes);
      return { decision };
    } catch (err) {
      return sendServiceError(reply, err);
    }
  });

  app.post('/api/decision-items/:id/withdraw', async (request, reply) => {
    const { id } = request.params as { id: string };
    const parsed = ReasonSchema.safeParse(request.body ?? {});
    if (!parsed.success) {
      return reply.code(400).send({ error: 'INVALID_INPUT', issues: parsed.error.issues });
    }
    try {
      const decision = await withdrawDecision(ctx.pool, id, parsed.data.reason);
      return { decision };
    } catch (err) {
      return sendServiceError(reply, err);
    }
  });

  app.post('/api/decision-items/:id/close', async (request, reply) => {
    const { id } = request.params as { id: string };
    const parsed = ReasonSchema.safeParse(request.body ?? {});
    if (!parsed.success) {
      return reply.code(400).send({ error: 'INVALID_INPUT', issues: parsed.error.issues });
    }
    try {
      const decision = await closeDecision(ctx.pool, id, parsed.data.reason);
      return { decision };
    } catch (err) {
      return sendServiceError(reply, err);
    }
  });
}
