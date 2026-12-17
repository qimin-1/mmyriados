import type { FastifyInstance, FastifyReply } from 'fastify';
import { z } from 'zod';
import { nextCronRunAfter, withTransaction } from '@ai-town/kernel-core';
import { previewScheduleSpec } from '../services/v72-work-actions-service.js';
import { recordPlaybookOutcome } from '@ai-town/municipal-zones';
import { approveOrRejectTaskTx, recordInspectionProbeTx } from '@ai-town/zone-gateway';
import { approvalExpiresAt } from '../services/approval-ttl.js';
import type { TownServerContext } from '../context.js';

/**
 * The most recent screen frame per zone, held in memory only.
 *
 * One frame, 30 seconds, read-and-keep: enough for a phone opening the relay
 * panel after the desktop pushed a frame, and short enough that a stale screen
 * is never mistaken for a live one. Nothing here is persisted — the relay stays
 * a relay.
 */
const LATEST_FRAME_TTL_MS = 30_000;
const latestFrames = new Map<string, { mime: string; data: string; at: number }>();

function storeFrame(zoneId: string, mime: string, data: string): void {
  latestFrames.set(zoneId, { mime, data, at: Date.now() });
}

function readFrame(zoneId: string): { mime: string; data: string; ageMs: number } | null {
  const entry = latestFrames.get(zoneId);
  if (!entry) return null;
  const age = Date.now() - entry.at;
  if (age > LATEST_FRAME_TTL_MS) {
    latestFrames.delete(zoneId);
    return null;
  }
  return { mime: entry.mime, data: entry.data, ageMs: age };
}
import { decideApprovalTx } from '../services/approval-decision.js';
import { registerScreenTap } from '../services/screen-tap.js';
import { approvalDeps } from '../services/approval-deps.js';
import { readInjectedPlaybooks } from '../services/tool-repo-memory.js';
import { validateReviewerZoneAccess } from '../services/reviewer-zone-access.js';

const DecideApprovalSchema = z.object({
  decision: z.enum(['APPROVED', 'REJECTED']),
  note: z.string().max(1000).optional(),
});

const CreateScheduleSchema = z.object({
  scheduleKind: z.enum(['SYSTEM_LIFE_PULSE', 'AI_SELF_TIMER', 'USER_CUSTOM']).default('USER_CUSTOM'),
  creatorAgentId: z.string().nullable().optional(),
  targetAgentId: z.string().min(1),
  zoneId: z.string().min(1),
  triggerMode: z.enum(['DELAY_ONCE', 'CRON_REPEAT']),
  cronExpr: z.string().nullable().optional(),
  delayMinutes: z.number().int().positive().optional(),
  wakeReason: z.string().min(1),
  maxRuns: z.number().int().positive().nullable().optional(),
  perRunTokenBudget: z.number().int().positive().optional(),
  misfire: z.string().trim().min(1).max(24).optional(),
});

/** Shared approve/reject handler: both require a verified evidenceRef. */
async function decideTask(
  ctx: TownServerContext,
  reply: FastifyReply,
  params: { id: string },
  rawBody: unknown,
  verdict: 'APPROVE' | 'REJECT',
): Promise<unknown> {
  const parsed = z
    .object({
      reviewerAgentId: z.string().min(1),
      evidenceRef: z.string().min(1),
      feedback: z.string().max(2000).optional(),
    })
    .safeParse(rawBody);
  if (!parsed.success) {
    return reply.code(400).send({ error: 'INVALID_INPUT', issues: parsed.error.issues });
  }

  try {
    const result = await approveOrRejectTaskTx({
      pool: ctx.pool,
      hmacSecret: ctx.hmacSecret,
      maxManagerReworks: 3,
      taskId: params.id,
      reviewerAgentId: parsed.data.reviewerAgentId,
      verdict,
      evidenceRef: parsed.data.evidenceRef,
      feedback: parsed.data.feedback,
    });

    // The reviewer's verdict is the field feedback on the cards this task was
    // given (spec §3.4): the task passing review means the advice held up, a
    // rework request means it was applied and did not. Best-effort — a scoring
    // write must never fail the decision that already committed.
    void applyPlaybookOutcome(ctx.pool, params.id, verdict === 'APPROVE').catch(() => undefined);

    ctx.wsHub.publishVisual('AGENT_STATE_CHANGED', {
      taskId: params.id,
      lifecycleState: verdict === 'APPROVE' ? 'IDLE' : 'DISPATCHED',
      verdict: result.status,
    });
    return { ok: true, ...result };
  } catch (err) {
    const message = err instanceof Error ? err.message : 'decision failed';
    return reply.code(403).send({ error: 'DECISION_DENIED', message: ctx.scrubber.scrub(message) });
  }
}

/**
 * Scores every playbook card the task was given, then retires the ones that fell
 * below the review floor. Cards the task never saw are untouched: an unrelated
 * rework is not evidence about them.
 */
async function applyPlaybookOutcome(
  pool: TownServerContext['pool'],
  taskId: string,
  success: boolean,
): Promise<void> {
  const playbookIds = await readInjectedPlaybooks(pool, taskId);
  for (const playbookId of playbookIds) {
    await recordPlaybookOutcome(pool, playbookId, success);
  }
}

const CreateTaskSchema = z.object({
  title: z.string().trim().min(1).max(200),
  targetZoneId: z.string().trim().min(1).max(64),
  assignedAgentId: z.string().trim().min(1).max(64),
  reviewerAgentId: z.string().trim().min(1).max(64).nullable().optional(),
  priority: z.number().int().min(0).max(100).optional(),
  /** V7.2 §04: optional owner goal this task serves. */
  campaignId: z.string().uuid().optional(),
  objectiveSpec: z.record(z.string(), z.unknown()).optional(),
  virtualTokenLimit: z.number().int().positive().optional(),
});

export function registerOperationsRoutes(
  app: FastifyInstance,
  ctx: TownServerContext,
): void {
  // Tasks & Approvals
  app.get('/api/tasks', async (request) => {
    const q = request.query as {
      status?: string;
      zoneId?: string;
      agentId?: string;
      q?: string;
      limit?: string;
      cursor?: string;
    };
    const clauses: string[] = [];
    const values: unknown[] = [];
    if (q.status) {
      values.push(q.status);
      clauses.push(`status = $${values.length}`);
    }
    if (q.zoneId) {
      values.push(q.zoneId);
      clauses.push(`target_zone_id = $${values.length}`);
    }
    if (q.agentId) {
      values.push(q.agentId);
      clauses.push(`assigned_agent_id = $${values.length}`);
    }
    const term = typeof q.q === 'string' ? q.q.trim() : '';
    if (term) {
      // The console sends ?q= from its 查找 box; match title, objective, or id.
      values.push(`%${term.replace(/[\\%_]/g, (m) => `\\${m}`)}%`);
      clauses.push(
        `(title ILIKE $${values.length} ESCAPE '\\' OR COALESCE(objective_spec::text, '') ILIKE $${values.length} ESCAPE '\\' OR task_id::text ILIKE $${values.length} ESCAPE '\\')`,
      );
    }
    const whereSql = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
    const limit = Math.max(1, Math.min(200, Number(q.limit ?? 50) || 50));
    const offset = Math.max(0, Math.trunc(Number(q.cursor ?? 0)) || 0);
    values.push(limit + 1, offset);
    const res = await ctx.pool.query(
      `SELECT * FROM tasks ${whereSql} ORDER BY priority DESC, created_at DESC, task_id DESC LIMIT $${values.length - 1} OFFSET $${values.length}`,
      values,
    );
    const tasks = res.rows.slice(0, limit);
    const hasMore = res.rows.length > limit;
    return { tasks, ...(hasMore ? { nextCursor: String(offset + limit) } : {}) };
  });

  // ---- self-healing (spec 7.1) ------------------------------------------
  /**
   * Creates a task and dispatches it immediately.
   *
   * One call does both because a created-but-undispatched task is a trap: it sits
   * in QUEUED forever and looks like a hang.
   */
  app.post('/api/tasks', async (request, reply) => {
    const parsed = CreateTaskSchema.safeParse(request.body);
    if (!parsed.success) {
      return reply.code(400).send({ error: 'INVALID_INPUT', issues: parsed.error.issues });
    }

    if (parsed.data.campaignId) {
      const campaign = await ctx.pool.query<{ campaign_id: string }>(
        `SELECT campaign_id FROM campaigns WHERE campaign_id = $1`,
        [parsed.data.campaignId],
      );
      if (campaign.rowCount === 0) {
        return reply.code(400).send({ error: 'CAMPAIGN_NOT_FOUND' });
      }
    }

    // A reviewer the gateway will refuse to let probe the target zone would park
    // the task in VERIFY_PENDING forever; refuse the assignment up front.
    const reviewerCheck = await validateReviewerZoneAccess(
      ctx.pool,
      parsed.data.targetZoneId,
      parsed.data.reviewerAgentId,
    );
    if (!reviewerCheck.ok) {
      return reply.code(reviewerCheck.status).send({
        error: reviewerCheck.error,
        message: reviewerCheck.message,
      });
    }

    /*
     * The row and its dispatch event are one unit.
     *
     * They were written on two different connections, so a failure between them left
     * a QUEUED task with no event — invisible to every dispatcher until the 120 s
     * queued sweep noticed it — and a retry made a second task. One transaction means
     * either both exist or neither does.
     */
    const taskId = await withTransaction(ctx.pool, async (client) => {
      const created = await client.query<{ task_id: string }>(
        `INSERT INTO tasks
           (campaign_id, title, target_zone_id, assigned_agent_id, reviewer_agent_id, status,
            priority, objective_spec, virtual_token_limit)
         VALUES ($8, $1, $2, $3, $4, 'QUEUED', $5, $6::jsonb, $7)
         RETURNING task_id`,
        [
          parsed.data.title,
          parsed.data.targetZoneId,
          parsed.data.assignedAgentId,
          parsed.data.reviewerAgentId ?? null,
          parsed.data.priority ?? 50,
          JSON.stringify(parsed.data.objectiveSpec ?? {}),
          // Spec §5.3: a normal task's soft budget is 150,000, matching the schema default.
          parsed.data.virtualTokenLimit ?? 150_000,
          parsed.data.campaignId ?? null,
        ],
      );
      const id = created.rows[0]!.task_id;
      await ctx.eventQueue.enqueueEvent(client as never, {
        eventType: 'TASK_DISPATCH',
        targetAgentId: parsed.data.assignedAgentId,
        priority: 100,
        urgent: true,
        payload: { taskId: id },
      });
      return id;
    });

    return reply.code(201).send({ ok: true, taskId });
  });

  /** Reads one task; used by tests and by the console after a dispatch. */
  app.get('/api/tasks/:id', async (request, reply) => {
    const { id } = request.params as { id: string };
    const res = await ctx.pool.query(
      `SELECT task_id, title, status, target_zone_id, assigned_agent_id,
              reviewer_agent_id, rework_count, tokens_consumed, attempt, version,
              block_reason, output_artifacts, inspection_evidence, created_at, completed_at
         FROM tasks WHERE task_id = $1`,
      [id],
    );
    if (res.rows.length === 0) {
      return reply.code(404).send({ error: 'NOT_FOUND' });
    }
    return { task: res.rows[0] };
  });

  app.post('/api/tasks/:id/heal', async (request) => {
    const { id } = request.params as { id: string };
    const outcome = await ctx.selfHealing.heal(id);
    return { ok: true, outcome };
  });

  app.post('/api/audit/sweep', async () => {
    const summary = await ctx.selfHealing.auditSweep();
    return { ok: true, summary, nextAuditAt: ctx.selfHealing.nextAuditAt().toISOString() };
  });

  app.get('/api/audit/status', async () => ({
    ok: true,
    nextAuditAt: ctx.selfHealing.nextAuditAt().toISOString(),
  }));

  app.get('/api/approvals', async (request) => {
    const q = request.query as { status?: string };
    const statusFilter = q.status && q.status !== 'ALL' ? q.status : null;
    const res = statusFilter
      ? await ctx.pool.query(
          `SELECT * FROM approval_requests WHERE status = $1 ORDER BY created_at DESC`,
          [statusFilter],
        )
      : await ctx.pool.query(`SELECT * FROM approval_requests ORDER BY created_at DESC`);
    return { approvals: res.rows };
  });

  app.post('/api/approvals/:id/decide', async (request, reply) => {
    const { id } = request.params as { id: string };
    const parsed = DecideApprovalSchema.safeParse(request.body);
    if (!parsed.success) {
      return reply.code(400).send({ error: 'INVALID_INPUT', issues: parsed.error.issues });
    }

    /*
     * One decision path for every entry point.
     *
     * An IM card, the phone, and this route all have to mean the same thing by
     * "approve": mark the row, then resume the parked task and wake its agent.
     * Keeping the logic here made a second caller a copy of it.
     */
    const result = await decideApprovalTx({
      ...approvalDeps(ctx, request.townUser?.username ?? 'OWNER'),
      approvalId: id,
      decision: parsed.data.decision,
    });

    if (!result.ok) {
      return reply.code(404).send({ error: 'NOT_FOUND', message: result.reason });
    }
    ctx.wsHub.publishAlert('APPROVAL_DECIDED', { approvalId: id, decision: parsed.data.decision });
    return { ok: true, approval: result.approval, effects: result.effects };
  });

  // ---- Inspection / approval plane -------------------------------------
  // The gateway owns HMAC signing and verification; these routes only carry
  // the request through, so the tamper-evident chain cannot be bypassed here.

  app.post('/api/tasks/:id/inspect', async (request, reply) => {
    const { id } = request.params as { id: string };
    const parsed = z
      .object({
        reviewerAgentId: z.string().min(1),
        zoneId: z.string().min(1),
        stepSeq: z.number().int().min(0).default(0),
        probeType: z
          .enum(['inspect_workspace_diff', 'inspect_state_probe', 'inspect_terminal_tail'])
          .default('inspect_state_probe'),
      })
      .safeParse(request.body);
    if (!parsed.success) {
      return reply.code(400).send({ error: 'INVALID_INPUT', issues: parsed.error.issues });
    }

    try {
      const signed = await recordInspectionProbeTx({
        pool: ctx.pool,
        hmacSecret: ctx.hmacSecret,
        taskId: id,
        reviewerAgentId: parsed.data.reviewerAgentId,
        zoneId: parsed.data.zoneId,
        stepSeq: parsed.data.stepSeq,
        probeType: parsed.data.probeType,
      });
      return { ok: true, evidenceRef: signed.evidenceRef, ts: signed.ts };
    } catch (err) {
      const message = err instanceof Error ? err.message : 'inspection failed';
      return reply.code(403).send({ error: 'INSPECTION_DENIED', message: ctx.scrubber.scrub(message) });
    }
  });

  app.post('/api/tasks/:id/approve', async (request, reply) => {
    return decideTask(ctx, reply, request.params as { id: string }, request.body, 'APPROVE');
  });

  app.post('/api/tasks/:id/reject', async (request, reply) => {
    return decideTask(ctx, reply, request.params as { id: string }, request.body, 'REJECT');
  });

  /**
   * Chain #8: a task needs the owner's eyes — a slider, a face check, a payment
   * confirmation — and parks itself while the owner takes over the screen.
   *
   * Suspension, the pending approval row and the OTP window are one transaction,
   * so a task can never be left suspended with no way to hand it back.
   */
  app.post('/api/tasks/:id/request-screen-assist', async (request, reply) => {
    const { id } = request.params as { id: string };
    const parsed = z
      .object({
        reason: z.string().trim().min(1).max(300),
        zoneId: z.string().trim().min(1).max(64).optional(),
      })
      .safeParse(request.body ?? {});
    if (!parsed.success) {
      return reply.code(400).send({ error: 'INVALID_INPUT', issues: parsed.error.issues });
    }

    const taskRes = await ctx.pool.query<{
      task_id: string;
      target_zone_id: string;
      assigned_agent_id: string | null;
      status: string;
    }>(
      `SELECT task_id, target_zone_id, assigned_agent_id, status FROM tasks WHERE task_id = $1`,
      [id],
    );
    const task = taskRes.rows[0];
    if (!task) {
      return reply.code(404).send({ error: 'NOT_FOUND', message: `Task ${id} not found` });
    }
    if (task.status === 'COMPLETED' || task.status === 'FAILED_ESCALATED') {
      return reply
        .code(409)
        .send({ error: 'TASK_CLOSED', message: `Task ${id} is already ${task.status}` });
    }

    const zoneId = parsed.data.zoneId ?? task.target_zone_id;
    await withTransaction(ctx.pool, async (client) => {
      await client.query(
        `UPDATE tasks
            SET status = 'SUSPENDED_HUMAN_ASSIST',
                otp_grant_until = NOW() + INTERVAL '5 minutes'
          WHERE task_id = $1`,
        [id],
      );
      if (task.assigned_agent_id) {
        await client.query(
          `UPDATE agents
              SET lifecycle_state = 'SUSPENDED_HUMAN_ASSIST'
            WHERE agent_id = $1 AND lifecycle_state <> 'SUSPENDED_HUMAN_ASSIST'`,
          [task.assigned_agent_id],
        );
      }
      await client.query(
        `INSERT INTO approval_requests
           (task_id, agent_id, zone_id, risk_category, action_summary,
            frozen_call_args, status, expires_at)
         VALUES ($1, $2, $3, 'HUMAN_SCREEN_ASSIST', $4, $5::jsonb, 'PENDING', $6)`,
        [
          id,
          task.assigned_agent_id ?? 'owner',
          zoneId,
          parsed.data.reason,
          JSON.stringify({ action: 'HUMAN_SCREEN_ASSIST', taskId: id, zoneId }),
          approvalExpiresAt(),
        ],
      );
    });

    ctx.wsHub.publishAlert('HUMAN_SCREEN_ASSIST', {
      taskId: id,
      zoneId,
      reason: parsed.data.reason,
      otpWindowMinutes: 5,
    });
    ctx.wsHub.publishVisual('AGENT_STATE_CHANGED', {
      agentId: task.assigned_agent_id ?? 'unknown',
      lifecycleState: 'SUSPENDED_HUMAN_ASSIST',
      zoneId,
      taskId: id,
    });

    return { ok: true, taskId: id, zoneId, otpWindowMinutes: 5 };
  });

  /**
   * Chain #8: relays one live screen frame from an edge device into the 3D scene.
   *
   * Forwarded, never stored: a screen is transient by nature and persisting it
   * would turn a relay into an archive of whatever happened to be on screen.
   */
  app.post('/api/screen/:zoneId/frame', async (request, reply) => {
    const { zoneId } = request.params as { zoneId: string };
    const parsed = z
      .object({
        mime: z.string().trim().min(3).max(64),
        data: z.string().min(1),
        clickReticle: z.object({ x: z.number(), y: z.number() }).nullable().optional(),
      })
      .safeParse(request.body ?? {});
    if (!parsed.success) {
      return reply.code(400).send({ error: 'INVALID_INPUT', issues: parsed.error.issues });
    }

    storeFrame(zoneId, parsed.data.mime, parsed.data.data);
    ctx.wsHub.publishScreen('SCREEN_FRAME', {
      zoneId,
      mime: parsed.data.mime,
      base64OrUrl: parsed.data.data,
      clickReticle: parsed.data.clickReticle ?? null,
      receivedAt: new Date().toISOString(),
    });

    return { ok: true, zoneId, bytes: parsed.data.data.length };
  });

  /**
   * The current frame, for a device that was not connected when it was pushed.
   *
   * Answers `{ frame: null }` rather than 404 when there is nothing recent: an
   * empty relay is a normal state the panel renders, not an error.
   */
  /**
   * Records one tap on a relayed screen.
   *
   * The tap used to be posted as a chat message to `sentinel`, which cannot touch a
   * desktop: the worker parked in `SUSPENDED_HUMAN_ASSIST` never learned the owner had
   * clicked. This route finds that task, appends the coordinates to its handoff queue and
   * dispatches the executor.
   */
  app.post('/api/screen/:zoneId/tap', async (request, reply) => {
    const { zoneId } = request.params as { zoneId: string };
    const parsed = z
      .object({
        x: z.number().min(0).max(100),
        y: z.number().min(0).max(100),
        taskId: z.string().uuid().optional(),
      })
      .safeParse(request.body ?? {});
    if (!parsed.success) {
      return reply.code(400).send({ error: 'INVALID_INPUT', issues: parsed.error.issues });
    }

    const result = await registerScreenTap(
      ctx.pool,
      (frame) => ctx.eventQueue.enqueueEvent(ctx.pool, frame),
      {
        zoneId,
        xPercent: parsed.data.x,
        yPercent: parsed.data.y,
        ...(parsed.data.taskId ? { taskId: parsed.data.taskId } : {}),
      },
    );
    if (!result.ok) {
      return reply.code(409).send({ error: 'NO_HANDOFF', message: result.reason });
    }
    ctx.wsHub.publishScreen('SCREEN_TAP', {
      zoneId,
      x: parsed.data.x,
      y: parsed.data.y,
      taskId: result.taskId ?? null,
    });
    return { zoneId, ...result };
  });

  /**
   * The task currently waiting for a person in this zone, or null.
   *
   * The relay panel needs the task id to *do* anything with the tap — it used to send bare
   * coordinates and guess, and the handoff button called `completeHandoff(null)` which throws.
   * Reading it from the server is the only source that cannot drift.
   */
  app.get('/api/screen/:zoneId/handoff', async (request) => {
    const { zoneId } = request.params as { zoneId: string };
    const res = await ctx.pool.query<{
      task_id: string;
      assigned_agent_id: string | null;
      title: string;
    }>(
      `SELECT task_id, assigned_agent_id, title FROM tasks
        WHERE target_zone_id = $1 AND status = 'SUSPENDED_HUMAN_ASSIST'
        ORDER BY created_at DESC
        LIMIT 1`,
      [zoneId],
    );
    const row = res.rows[0];
    return row
      ? { handoff: { taskId: row.task_id, agentId: row.assigned_agent_id, title: row.title } }
      : { handoff: null };
  });

  app.get('/api/screen/:zoneId/latest', async (request) => {
    const { zoneId } = request.params as { zoneId: string };
    const frame = readFrame(zoneId);
    return frame === null
      ? { frame: null }
      : { frame: { mime: frame.mime, data: frame.data, ageMs: frame.ageMs } };
  });

  app.post('/api/tasks/:id/screen-handoff-done', async (request, reply) => {
    const { id } = request.params as { id: string };
    /*
     * All four writes in one transaction.
     *
     * Measured before this change: the task moved to QUEUED, the approval closed, the agent
     * released and the dispatch enqueued as four independent statements. A failure after the
     * first left the task QUEUED with the approval already closed and no dispatch queued —
     * the owner would see "handoff done" on a task nothing was ever going to run. The route
     * at line 358 of this file already wraps its writes; this one now matches it.
     */
    const outcome = await withTransaction(ctx.pool, async (client) => {
      const tRes = await client.query<{ task_id: string; assigned_agent_id: string | null }>(
        `UPDATE tasks
         SET status = 'QUEUED', priority = 100
         WHERE task_id = $1 AND status = 'SUSPENDED_HUMAN_ASSIST'
         RETURNING task_id, assigned_agent_id`,
        [id],
      );
      if (tRes.rowCount === 0) return { found: false as const };

      await client.query(
        `UPDATE approval_requests
         SET status = 'APPROVED', decided_by = $2, decided_at = NOW()
         WHERE task_id = $1 AND risk_category = 'HUMAN_SCREEN_ASSIST' AND status = 'PENDING'`,
        [id, request.townUser?.username ?? 'OWNER'],
      );

      const agentId = tRes.rows[0]!.assigned_agent_id;
      if (agentId) {
        await client.query(
          `UPDATE agents
           SET lifecycle_state = 'DISPATCHED', wait_priority = 100, queued_since = NOW()
           WHERE agent_id = $1 AND lifecycle_state = 'SUSPENDED_HUMAN_ASSIST'`,
          [agentId],
        );
        // Queued on the same client, so a rollback takes the event with it.
        await ctx.eventQueue.enqueueEvent(client as never, {
          eventType: 'TASK_DISPATCH',
          targetAgentId: agentId,
          urgent: true,
          priority: 100,
          payload: { taskId: id, resumedFromHumanScreenAssist: true },
        });
      }
      return { found: true as const, agentId };
    });

    if (!outcome.found) {
      return reply.code(404).send({ error: 'NOT_FOUND', message: 'Suspended human-assist task not found' });
    }
    return { ok: true, taskId: id, resumedAgentId: outcome.agentId };
  });

  // Schedules
  app.get('/api/schedules', async (request) => {
    const q = request.query as { zoneId?: string; agentId?: string; enabledOnly?: string };
    const schedules = await ctx.chrono.listSchedules(ctx.pool, {
      zoneId: q.zoneId,
      targetAgentId: q.agentId,
      enabledOnly: q.enabledOnly === 'true',
    });
    return { schedules };
  });

  app.post('/api/schedules', async (request, reply) => {
    const parsed = CreateScheduleSchema.safeParse(request.body);
    if (!parsed.success) {
      return reply.code(400).send({ error: 'INVALID_INPUT', issues: parsed.error.issues });
    }
    const ownerTz = await ctx.configStore.getValue('global.owner_timezone').catch(() => 'Asia/Shanghai');
    const schedule = await ctx.chrono.createSchedule(ctx.pool, {
      ...parsed.data,
      timeZone: ownerTz,
    });
    return reply.code(201).send({ schedule });
  });

  app.patch('/api/schedules/:id', async (request, reply) => {
    const { id } = request.params as { id: string };
    const body = (request.body ?? {}) as {
      enabled?: boolean;
      wakeReason?: string;
      title?: string;
      cronExpr?: string;
      expression?: string;
      timezone?: string;
      targetAgentId?: string;
      targetRef?: string;
      zoneId?: string;
      tokenLimit?: number;
      perRunTokenBudget?: number;
      misfire?: string;
      runAt?: string;
    };
    const nextCron = body.cronExpr ?? body.expression ?? null;
    let nextRunAt: Date | null = null;
    if (nextCron !== null) {
      const tz = body.timezone ?? (await ctx.configStore.getValue('global.owner_timezone').catch(() => 'Asia/Shanghai')) ?? 'Asia/Shanghai';
      const check = previewScheduleSpec(nextCron, tz, 'CRON');
      if (!check.ok) return reply.code(check.statusCode).send({ error: check.error, message: check.message });
      nextRunAt = nextCronRunAfter(nextCron, tz, new Date());
    } else if (body.runAt && Number.isFinite(new Date(body.runAt).getTime())) {
      nextRunAt = new Date(body.runAt);
    }
    const reason = body.wakeReason ?? body.title ?? null;
    const target = body.targetAgentId ?? (body.targetRef ? body.targetRef.replace(/^agent:/, '') : null);
    const budget = body.perRunTokenBudget ?? body.tokenLimit ?? null;
    const res = await ctx.pool.query(
      `UPDATE agent_schedules
       SET enabled = COALESCE($2, enabled),
           wake_reason = COALESCE($3, wake_reason),
           cron_expr = COALESCE($4, cron_expr),
           target_agent_id = COALESCE($5, target_agent_id),
           zone_id = COALESCE($6, zone_id),
           per_run_token_budget = COALESCE($7, per_run_token_budget),
           misfire = COALESCE($8, misfire),
           next_run_at = COALESCE($9, next_run_at),
           version = version + 1
       WHERE schedule_id = $1
       RETURNING *`,
      [
        id,
        body.enabled ?? null,
        reason,
        nextCron,
        target,
        body.zoneId ?? null,
        budget != null && Number.isFinite(Number(budget)) ? Math.max(1, Math.trunc(Number(budget))) : null,
        body.misfire ?? null,
        nextRunAt,
      ],
    );
    if (res.rowCount === 0) return reply.code(404).send({ error: 'NOT_FOUND' });
    return { schedule: res.rows[0] };
  });

  app.delete('/api/schedules/:id', async (request, reply) => {
    const { id } = request.params as { id: string };
    const ok = await ctx.chrono.cancelSchedule(ctx.pool, id);
    if (!ok) return reply.code(404).send({ error: 'NOT_FOUND' });
    return { ok: true, scheduleId: id };
  });

  app.post('/api/schedules/:id/trigger-now', async (request, reply) => {
    const { id } = request.params as { id: string };
    /*
     * A manual run carries the schedule's REAL configuration.
     *
     * The old payload had only id/zone/reason, so the consumer fell back to
     * `AI_SELF_TIMER` and a 50000-token budget regardless of what the schedule said:
     * a 20000-budget system pulse ran as a self-timer with 2.5x the allowance. It also
     * marked the event as a manual run so the schedule's no-op streak is not touched
     * by an on-demand trigger.
     */
    const res = await ctx.pool.query<{
      target_agent_id: string;
      zone_id: string;
      wake_reason: string;
      schedule_kind: string;
      per_run_token_budget: string | number;
    }>(
      `SELECT target_agent_id, zone_id, wake_reason, schedule_kind, per_run_token_budget
         FROM agent_schedules WHERE schedule_id = $1`,
      [id],
    );
    const row = res.rows[0];
    if (!row) return reply.code(404).send({ error: 'NOT_FOUND' });
    const ev = await ctx.eventQueue.enqueueEvent(ctx.pool, {
      eventType: 'SCHEDULE_DUE',
      targetAgentId: row.target_agent_id,
      urgent: true,
      priority: 80,
      payload: {
        scheduleId: id,
        zoneId: row.zone_id,
        wakeReason: row.wake_reason,
        scheduleKind: row.schedule_kind,
        perRunTokenBudget: Number(row.per_run_token_budget),
        manualRun: true,
      },
    });
    return { ok: true, eventId: ev.eventId };
  });
}
