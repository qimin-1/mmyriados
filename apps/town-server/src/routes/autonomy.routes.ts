/**
 * V7.2 Wave 1 autonomy routes (§16.2):
 *   /api/business-intents, /api/deliveries, /api/waits, /api/handover-receipts,
 *   /api/input-snapshots, /api/resource-conflicts, /api/jobs
 */
import type { FastifyInstance, FastifyReply } from 'fastify';
import { z } from 'zod';
import type { TownServerContext } from '../context.js';
import {
  CoordinationError,
  cancelAsyncJob,
  createWait,
  getAsyncJob,
  getWait,
  listAsyncJobs,
  listHandoverReceipts,
  listWaits,
  recheckHandover,
  recheckWait,
  recordHandoverReceipt,
  redeliverHandover,
  refreshAsyncJob,
} from '../services/autonomy-coordination-service.js';
import {
  correctInputSnapshot,
  createOrGetConflict,
  freezeInputSnapshot,
  getInputSnapshot,
  listInputSnapshots,
  listResourceConflicts,
  previewResourceConflict,
  previewSnapshotCorrection,
  recheckResourceConflict,
  resolveResourceConflict,
} from '../services/autonomy-evidence-service.js';
import {
  DeliveryIntentError,
  getBusinessIntent,
  getDeliveryProof,
  listBusinessIntents,
  listDeliveries,
  previewRepeatIntent,
  reconcileDelivery,
  reconcileIntent,
  repeatIntent,
  retryDelivery,
} from '../services/delivery-intent-service.js';

function handleErr(reply: FastifyReply, err: unknown): FastifyReply {
  if (err instanceof DeliveryIntentError || err instanceof CoordinationError) {
    return reply.code(err.status).send({
      error: err.code,
      message: err.message,
      ...(err.detail === undefined ? {} : { detail: err.detail }),
    });
  }
  throw err;
}

const ReconcileIntentSchema = z.object({
  observedState: z.enum(['CONFIRMED', 'PROVEN_ABSENT', 'UNKNOWN', 'CANCELLED']),
  receiptRef: z.string().max(256).optional(),
  expectedVersion: z.number().int().positive().optional(),
});

const RepeatIntentSchema = z.object({
  reason: z.string().trim().min(1).max(1000),
  confirmationRef: z.string().trim().min(1).max(256),
  expectedVersion: z.number().int().positive().optional(),
});

const ReconcileDeliverySchema = z.object({
  outcome: z.enum(['DELIVERED', 'FAILED', 'UNKNOWN']),
  proofRef: z.string().max(256).optional(),
  providerRef: z.string().max(256).optional(),
  expectedVersion: z.number().int().positive().optional(),
});

const RetryDeliverySchema = z.object({
  absenceEvidenceRef: z.string().max(256).optional(),
  expectedVersion: z.number().int().positive().optional(),
});

const CreateWaitSchema = z.object({
  subjectRef: z.string().trim().min(1).max(256),
  kind: z.string().trim().min(1).max(32),
  conditionSpec: z.record(z.string(), z.unknown()).default({}),
  deadline: z.string().datetime(),
  ownerRef: z.string().trim().min(1).max(128),
  mode: z.enum(['AUTO', 'MANUAL']).optional(),
  resumeKey: z.string().max(256).optional(),
});

const RecheckWaitSchema = z.object({
  satisfied: z.boolean().optional(),
  successorRef: z.string().max(256).optional(),
  resumeKey: z.string().max(256).optional(),
  progressNote: z.string().max(512).optional(),
});

const CreateHandoverSchema = z.object({
  businessKey: z.string().trim().min(1).max(256),
  consumerId: z.string().trim().min(1).max(128),
  required: z.boolean().optional(),
  ownerRef: z.string().max(128).optional(),
  payloadRef: z.string().trim().min(1).max(512),
  payloadHash: z.string().max(128).optional(),
  deadline: z.string().datetime().nullable().optional(),
});

const RecheckHandoverSchema = z.object({
  state: z.enum(['RECEIVED', 'HANDLED', 'BLOCKED', 'EXPIRED', 'WAIVED']).optional(),
  resultRef: z.string().max(256).optional(),
});

const SnapshotCandidateSchema = z.object({
  sourceKey: z.string().trim().min(1).max(256),
  artifactUri: z.string().max(256).optional(),
  digest: z.string().max(128).optional(),
  confirmedAt: z.string().datetime(),
  completed: z.boolean().optional(),
  isRunOutput: z.boolean().optional(),
});

const FreezeSnapshotSchema = z.object({
  runId: z.string().uuid().nullable().optional(),
  nodeKey: z.string().trim().min(1).max(128),
  windowStart: z.string().datetime(),
  windowEnd: z.string().datetime(),
  sourcePolicy: z.record(z.string(), z.unknown()).optional(),
  candidates: z.array(SnapshotCandidateSchema).max(500),
});

const CorrectSnapshotSchema = z.object({
  candidates: z.array(SnapshotCandidateSchema).max(500),
  reason: z.string().trim().min(1).max(1000),
  previewDigest: z.string().max(128).optional(),
});

const CreateConflictSchema = z.object({
  resourceKey: z.string().trim().min(1).max(256),
  scopeKey: z.string().trim().min(1).max(256),
  factRev: z.string().trim().min(1).max(128),
  contenders: z.array(z.record(z.string(), z.unknown())).min(1).max(50),
  ownerRef: z.string().max(128).optional(),
});

const ResolveConflictSchema = z.object({
  selectedAction: z.record(z.string(), z.unknown()),
  currentFactRev: z.string().trim().min(1).max(128),
  expectedVersion: z.number().int().positive().optional(),
  authorizationRef: z.string().max(256).optional(),
});

export function registerAutonomyRoutes(app: FastifyInstance, ctx: TownServerContext): void {
  // ---- business-intents (D88) ------------------------------------------
  app.get('/api/business-intents', async (request) => {
    const q = request.query as { state?: string; objectRef?: string; limit?: string };
    const intents = await listBusinessIntents(ctx.pool, {
      ...(q.state ? { state: q.state } : {}),
      ...(q.objectRef ? { objectRef: q.objectRef } : {}),
      ...(q.limit ? { limit: Number(q.limit) } : {}),
    });
    return { intents };
  });

  app.get('/api/business-intents/:id', async (request, reply) => {
    const { id } = request.params as { id: string };
    const intent = await getBusinessIntent(ctx.pool, id);
    if (!intent) return reply.code(404).send({ error: 'INTENT_NOT_FOUND' });
    return { intent };
  });

  app.post('/api/business-intents/:id/reconcile', async (request, reply) => {
    const { id } = request.params as { id: string };
    const parsed = ReconcileIntentSchema.safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({ error: 'INVALID_INPUT', issues: parsed.error.issues });
    try {
      const intent = await reconcileIntent(ctx.pool, id, {
        observedState: parsed.data.observedState,
        ...(parsed.data.receiptRef !== undefined ? { receiptRef: parsed.data.receiptRef } : {}),
        ...(parsed.data.expectedVersion !== undefined ? { expectedVersion: parsed.data.expectedVersion } : {}),
      });
      return { intent };
    } catch (err) {
      return handleErr(reply, err);
    }
  });

  app.post('/api/business-intents/:id/repeat-preview', async (request, reply) => {
    const { id } = request.params as { id: string };
    try {
      return await previewRepeatIntent(ctx.pool, id);
    } catch (err) {
      return handleErr(reply, err);
    }
  });

  app.post('/api/business-intents/:id/repeat', async (request, reply) => {
    const { id } = request.params as { id: string };
    const parsed = RepeatIntentSchema.safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({ error: 'INVALID_INPUT', issues: parsed.error.issues });
    try {
      const res = await repeatIntent(ctx.pool, id, {
        reason: parsed.data.reason,
        confirmationRef: parsed.data.confirmationRef,
        ...(parsed.data.expectedVersion !== undefined ? { expectedVersion: parsed.data.expectedVersion } : {}),
      });
      return reply.code(201).send(res);
    } catch (err) {
      return handleErr(reply, err);
    }
  });

  // ---- deliveries (D52) ------------------------------------------------
  app.get('/api/deliveries', async (request) => {
    const q = request.query as { state?: string; channelRef?: string; intentId?: string; limit?: string };
    const deliveries = await listDeliveries(ctx.pool, {
      ...(q.state ? { state: q.state } : {}),
      ...(q.channelRef ? { channelRef: q.channelRef } : {}),
      ...(q.intentId ? { intentId: q.intentId } : {}),
      ...(q.limit ? { limit: Number(q.limit) } : {}),
    });
    return { deliveries };
  });

  app.get('/api/deliveries/:id/proof', async (request, reply) => {
    const { id } = request.params as { id: string };
    try {
      return await getDeliveryProof(ctx.pool, id);
    } catch (err) {
      return handleErr(reply, err);
    }
  });

  app.post('/api/deliveries/:id/reconcile', async (request, reply) => {
    const { id } = request.params as { id: string };
    const parsed = ReconcileDeliverySchema.safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({ error: 'INVALID_INPUT', issues: parsed.error.issues });
    try {
      const delivery = await reconcileDelivery(ctx.pool, id, {
        outcome: parsed.data.outcome,
        ...(parsed.data.proofRef !== undefined ? { proofRef: parsed.data.proofRef } : {}),
        ...(parsed.data.providerRef !== undefined ? { providerRef: parsed.data.providerRef } : {}),
        ...(parsed.data.expectedVersion !== undefined ? { expectedVersion: parsed.data.expectedVersion } : {}),
      });
      return { delivery };
    } catch (err) {
      return handleErr(reply, err);
    }
  });

  app.post('/api/deliveries/:id/retry', async (request, reply) => {
    const { id } = request.params as { id: string };
    const parsed = RetryDeliverySchema.safeParse(request.body ?? {});
    if (!parsed.success) return reply.code(400).send({ error: 'INVALID_INPUT', issues: parsed.error.issues });
    try {
      const delivery = await retryDelivery(ctx.pool, id, {
        ...(parsed.data.absenceEvidenceRef !== undefined
          ? { absenceEvidenceRef: parsed.data.absenceEvidenceRef }
          : {}),
        ...(parsed.data.expectedVersion !== undefined ? { expectedVersion: parsed.data.expectedVersion } : {}),
      });
      return { delivery };
    } catch (err) {
      return handleErr(reply, err);
    }
  });

  // ---- waits (D85) -----------------------------------------------------
  app.get('/api/waits', async (request) => {
    const q = request.query as { state?: string; subjectRef?: string; limit?: string };
    return {
      waits: await listWaits(ctx.pool, {
        ...(q.state ? { state: q.state } : {}),
        ...(q.subjectRef ? { subjectRef: q.subjectRef } : {}),
        ...(q.limit ? { limit: Number(q.limit) } : {}),
      }),
    };
  });

  app.get('/api/waits/:id', async (request, reply) => {
    const { id } = request.params as { id: string };
    const wait = await getWait(ctx.pool, id);
    if (!wait) return reply.code(404).send({ error: 'WAIT_NOT_FOUND' });
    return { wait };
  });

  app.post('/api/waits', async (request, reply) => {
    const parsed = CreateWaitSchema.safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({ error: 'INVALID_INPUT', issues: parsed.error.issues });
    const wait = await createWait(ctx.pool, {
      subjectRef: parsed.data.subjectRef,
      kind: parsed.data.kind,
      conditionSpec: parsed.data.conditionSpec,
      deadline: new Date(parsed.data.deadline),
      ownerRef: parsed.data.ownerRef,
      ...(parsed.data.mode ? { mode: parsed.data.mode } : {}),
      ...(parsed.data.resumeKey !== undefined ? { resumeKey: parsed.data.resumeKey } : {}),
    });
    return reply.code(201).send({ wait });
  });

  app.post('/api/waits/:id/recheck', async (request, reply) => {
    const { id } = request.params as { id: string };
    const parsed = RecheckWaitSchema.safeParse(request.body ?? {});
    if (!parsed.success) return reply.code(400).send({ error: 'INVALID_INPUT', issues: parsed.error.issues });
    try {
      return await recheckWait(ctx.pool, id, {
        ...(parsed.data.satisfied !== undefined ? { satisfied: parsed.data.satisfied } : {}),
        ...(parsed.data.successorRef !== undefined ? { successorRef: parsed.data.successorRef } : {}),
        ...(parsed.data.resumeKey !== undefined ? { resumeKey: parsed.data.resumeKey } : {}),
        ...(parsed.data.progressNote !== undefined ? { progressNote: parsed.data.progressNote } : {}),
      });
    } catch (err) {
      return handleErr(reply, err);
    }
  });

  // ---- handover-receipts (D95) -----------------------------------------
  app.get('/api/handover-receipts', async (request) => {
    const q = request.query as { businessKey?: string; consumerId?: string; state?: string; limit?: string };
    return {
      handovers: await listHandoverReceipts(ctx.pool, {
        ...(q.businessKey ? { businessKey: q.businessKey } : {}),
        ...(q.consumerId ? { consumerId: q.consumerId } : {}),
        ...(q.state ? { state: q.state } : {}),
        ...(q.limit ? { limit: Number(q.limit) } : {}),
      }),
    };
  });

  app.post('/api/handover-receipts', async (request, reply) => {
    const parsed = CreateHandoverSchema.safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({ error: 'INVALID_INPUT', issues: parsed.error.issues });
    const handover = await recordHandoverReceipt(ctx.pool, {
      businessKey: parsed.data.businessKey,
      consumerId: parsed.data.consumerId,
      ...(parsed.data.required !== undefined ? { required: parsed.data.required } : {}),
      ...(parsed.data.ownerRef !== undefined ? { ownerRef: parsed.data.ownerRef } : {}),
      payloadRef: parsed.data.payloadRef,
      ...(parsed.data.payloadHash !== undefined ? { payloadHash: parsed.data.payloadHash } : {}),
      ...(parsed.data.deadline !== undefined
        ? { deadline: parsed.data.deadline ? new Date(parsed.data.deadline) : null }
        : {}),
    });
    return reply.code(201).send({ handover });
  });

  app.post('/api/handover-receipts/:id/recheck', async (request, reply) => {
    const { id } = request.params as { id: string };
    const parsed = RecheckHandoverSchema.safeParse(request.body ?? {});
    if (!parsed.success) return reply.code(400).send({ error: 'INVALID_INPUT', issues: parsed.error.issues });
    try {
      return await recheckHandover(ctx.pool, id, {
        ...(parsed.data.state !== undefined ? { state: parsed.data.state } : {}),
        ...(parsed.data.resultRef !== undefined ? { resultRef: parsed.data.resultRef } : {}),
      });
    } catch (err) {
      return handleErr(reply, err);
    }
  });

  app.post('/api/handover-receipts/:id/redeliver', async (request, reply) => {
    const { id } = request.params as { id: string };
    try {
      return await redeliverHandover(ctx.pool, id);
    } catch (err) {
      return handleErr(reply, err);
    }
  });

  // ---- input-snapshots (D94) -------------------------------------------
  app.get('/api/input-snapshots', async (request) => {
    const q = request.query as { runId?: string; nodeKey?: string; limit?: string };
    return {
      snapshots: await listInputSnapshots(ctx.pool, {
        ...(q.runId ? { runId: q.runId } : {}),
        ...(q.nodeKey ? { nodeKey: q.nodeKey } : {}),
        ...(q.limit ? { limit: Number(q.limit) } : {}),
      }),
    };
  });

  app.post('/api/input-snapshots', async (request, reply) => {
    const parsed = FreezeSnapshotSchema.safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({ error: 'INVALID_INPUT', issues: parsed.error.issues });
    const snapshot = await freezeInputSnapshot(ctx.pool, {
      runId: parsed.data.runId ?? null,
      nodeKey: parsed.data.nodeKey,
      windowStart: new Date(parsed.data.windowStart),
      windowEnd: new Date(parsed.data.windowEnd),
      ...(parsed.data.sourcePolicy ? { sourcePolicy: parsed.data.sourcePolicy } : {}),
      candidates: parsed.data.candidates.map((c) => ({
        sourceKey: c.sourceKey,
        confirmedAt: c.confirmedAt,
        ...(c.artifactUri !== undefined ? { artifactUri: c.artifactUri } : {}),
        ...(c.digest !== undefined ? { digest: c.digest } : {}),
        ...(c.completed !== undefined ? { completed: c.completed } : {}),
        ...(c.isRunOutput !== undefined ? { isRunOutput: c.isRunOutput } : {}),
      })),
    });
    return reply.code(201).send({ snapshot });
  });

  app.get('/api/input-snapshots/:id/items', async (request, reply) => {
    const { id } = request.params as { id: string };
    const snapshot = await getInputSnapshot(ctx.pool, id);
    if (!snapshot) return reply.code(404).send({ error: 'SNAPSHOT_NOT_FOUND' });
    return { snapshotId: snapshot.snapshot_id, rev: snapshot.snapshot_rev, items: snapshot.items_json, counts: snapshot.counts };
  });

  app.post('/api/input-snapshots/:id/correction-preview', async (request, reply) => {
    const { id } = request.params as { id: string };
    const parsed = z.object({ candidates: z.array(SnapshotCandidateSchema).max(500) }).safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({ error: 'INVALID_INPUT', issues: parsed.error.issues });
    try {
      return await previewSnapshotCorrection(
        ctx.pool,
        id,
        parsed.data.candidates.map((c) => ({
          sourceKey: c.sourceKey,
          confirmedAt: c.confirmedAt,
          ...(c.artifactUri !== undefined ? { artifactUri: c.artifactUri } : {}),
          ...(c.digest !== undefined ? { digest: c.digest } : {}),
          ...(c.completed !== undefined ? { completed: c.completed } : {}),
          ...(c.isRunOutput !== undefined ? { isRunOutput: c.isRunOutput } : {}),
        })),
      );
    } catch (err) {
      return handleErr(reply, err);
    }
  });

  app.post('/api/input-snapshots/:id/correct', async (request, reply) => {
    const { id } = request.params as { id: string };
    const parsed = CorrectSnapshotSchema.safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({ error: 'INVALID_INPUT', issues: parsed.error.issues });
    try {
      const snapshot = await correctInputSnapshot(ctx.pool, id, {
        reason: parsed.data.reason,
        ...(parsed.data.previewDigest ? { previewDigest: parsed.data.previewDigest } : {}),
        candidates: parsed.data.candidates.map((c) => ({
          sourceKey: c.sourceKey,
          confirmedAt: c.confirmedAt,
          ...(c.artifactUri !== undefined ? { artifactUri: c.artifactUri } : {}),
          ...(c.digest !== undefined ? { digest: c.digest } : {}),
          ...(c.completed !== undefined ? { completed: c.completed } : {}),
          ...(c.isRunOutput !== undefined ? { isRunOutput: c.isRunOutput } : {}),
        })),
      });
      return reply.code(201).send({ snapshot });
    } catch (err) {
      return handleErr(reply, err);
    }
  });

  // ---- resource-conflicts (D97) ----------------------------------------
  app.get('/api/resource-conflicts', async (request) => {
    const q = request.query as { state?: string; resourceKey?: string; limit?: string };
    return {
      conflicts: await listResourceConflicts(ctx.pool, {
        ...(q.state ? { state: q.state } : {}),
        ...(q.resourceKey ? { resourceKey: q.resourceKey } : {}),
        ...(q.limit ? { limit: Number(q.limit) } : {}),
      }),
    };
  });

  app.post('/api/resource-conflicts', async (request, reply) => {
    const parsed = CreateConflictSchema.safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({ error: 'INVALID_INPUT', issues: parsed.error.issues });
    const conflict = await createOrGetConflict(ctx.pool, {
      resourceKey: parsed.data.resourceKey,
      scopeKey: parsed.data.scopeKey,
      factRev: parsed.data.factRev,
      contenders: parsed.data.contenders,
      ...(parsed.data.ownerRef !== undefined ? { ownerRef: parsed.data.ownerRef } : {}),
    });
    return reply.code(201).send({ conflict });
  });

  app.post('/api/resource-conflicts/:id/preview', async (request, reply) => {
    const { id } = request.params as { id: string };
    try {
      return await previewResourceConflict(ctx.pool, id);
    } catch (err) {
      return handleErr(reply, err);
    }
  });

  app.post('/api/resource-conflicts/:id/resolve', async (request, reply) => {
    const { id } = request.params as { id: string };
    const parsed = ResolveConflictSchema.safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({ error: 'INVALID_INPUT', issues: parsed.error.issues });
    try {
      const conflict = await resolveResourceConflict(ctx.pool, id, {
        selectedAction: parsed.data.selectedAction,
        currentFactRev: parsed.data.currentFactRev,
        ...(parsed.data.expectedVersion !== undefined ? { expectedVersion: parsed.data.expectedVersion } : {}),
        ...(parsed.data.authorizationRef !== undefined ? { authorizationRef: parsed.data.authorizationRef } : {}),
      });
      return { conflict };
    } catch (err) {
      return handleErr(reply, err);
    }
  });

  app.post('/api/resource-conflicts/:id/recheck', async (request, reply) => {
    const { id } = request.params as { id: string };
    const body = (request.body ?? {}) as { observedFactRev?: string };
    try {
      const conflict = await recheckResourceConflict(ctx.pool, id, body.observedFactRev);
      return { conflict };
    } catch (err) {
      return handleErr(reply, err);
    }
  });

  // ---- jobs (D48) ------------------------------------------------------
  app.get('/api/jobs', async (request) => {
    const q = request.query as { taskId?: string; zoneId?: string; state?: string; limit?: string };
    return {
      jobs: await listAsyncJobs(ctx.pool, {
        ...(q.taskId ? { taskId: q.taskId } : {}),
        ...(q.zoneId ? { zoneId: q.zoneId } : {}),
        ...(q.state ? { state: q.state } : {}),
        ...(q.limit ? { limit: Number(q.limit) } : {}),
      }),
    };
  });

  app.get('/api/jobs/:id', async (request, reply) => {
    const { id } = request.params as { id: string };
    const job = await getAsyncJob(ctx.pool, id);
    if (!job) return reply.code(404).send({ error: 'JOB_NOT_FOUND' });
    return { job };
  });

  app.get('/api/jobs/:id/progress', async (request, reply) => {
    const { id } = request.params as { id: string };
    const job = await getAsyncJob(ctx.pool, id);
    if (!job) return reply.code(404).send({ error: 'JOB_NOT_FOUND' });
    return {
      jobId: job.job_id,
      state: job.state,
      progress: job.progress,
      heartbeatAt: job.heartbeat_at,
      deadline: job.deadline,
      lastReportSeq: Number(job.last_report_seq),
    };
  });

  app.post('/api/jobs/:id/refresh', async (request, reply) => {
    const { id } = request.params as { id: string };
    try {
      return { job: await refreshAsyncJob(ctx.pool, id) };
    } catch (err) {
      return handleErr(reply, err);
    }
  });

  app.post('/api/jobs/:id/cancel', async (request, reply) => {
    const { id } = request.params as { id: string };
    const body = (request.body ?? {}) as { reason?: string };
    try {
      return { job: await cancelAsyncJob(ctx.pool, id, body.reason) };
    } catch (err) {
      return handleErr(reply, err);
    }
  });
}
