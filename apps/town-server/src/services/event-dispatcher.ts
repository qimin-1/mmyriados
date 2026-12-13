/**
 * Dispatches every queued event to real work.
 *
 * Before this, only `TASK_DISPATCH` was consumed and everything else fell into a
 * log line plus `markDone` — which is how `REVIEW_REQUEST`, `SCHEDULE_DUE` and
 * `NEXUS_CASCADE` silently never ran.
 *
 * Each handler is explicit, and an unknown event type is reported rather than
 * swallowed, so a typo in an enqueue call shows up immediately.
 */
import { isEmergencyStopped, readEmergencyStop } from './emergency-stop.js';
import type { Pool } from 'pg';

import type { TaskExecutor } from './executor-lifecycle.js';
import { metricsFromUsage, noModelMetrics, writeActivation } from './activation-log.js';
import type { ReviewerRunner } from './reviewer-runner.js';
import { triagePerceptionAlert } from './perception-triage.js';

/** Payload shapes the handlers read; kept permissive on purpose. */
type Payload = Record<string, unknown>;

export interface QueuedEvent {
  readonly eventId: string | number;
  readonly eventType: string;
  readonly targetAgentId?: string | null;
  readonly payload: Payload;
  /**
   * Chain identity, carried through derived events.
   *
   * The queue has always stored these two columns and the breaker has always read
   * hop_depth, but no caller passed them, so every event was depth 0 with its own
   * correlation id and max_hop_depth 8 could never trip. Measured on the live
   * database: 1830 events, all depth 0, all distinct correlations.
   */
  readonly correlationId?: string;
  readonly hopDepth?: number;
}

export interface DispatcherDeps {
  pool: Pool;
  taskExecutor: Pick<TaskExecutor, 'runTask'>;
  reviewerRunner: Pick<ReviewerRunner, 'runReview'>;
  supervisor: { stopZone(zoneId: string, reason: string): Promise<unknown> };
  /**
   * Optional model, used only by perception triage.
   *
   * Absent means an alert is recorded at NORMAL urgency without a judgement —
   * degraded, not broken, and the reason is visible in the activation log.
   */
  modelRouter?: {
    chatCompletion(input: Record<string, unknown>): Promise<{
      message: { content: string | null };
    }>;
  };
  nexus: { probeNode?(nodeId: string): Promise<unknown> };
  wsHub: {
    publishVisual(kind: string, frame: Record<string, unknown>): void;
    publishAlert(kind: string, frame: Record<string, unknown>): void;
    /** The chat channel: a directive's answer has to reach the console. */
    publishChat(kind: string, frame: Record<string, unknown>): void;
  };
  eventQueue: {
    enqueueEvent(
      pool: Pool,
      input: {
        eventType: string;
        targetAgentId?: string;
        priority?: number;
        payload: Payload;
      },
    ): Promise<{ eventId: string | number }>;
  };
  scrubber: { scrub(value: string): string };
  /** Reports a scheduled wake's productivity back to its schedule row. */
  markScheduleOutcome(scheduleId: string, productive: boolean): Promise<void>;
  /** Runs one scheduled wakeup and reports whether it produced anything. */
  runScheduledWake(input: {
    agentId: string;
    zoneId: string;
    wakeReason: string;
    tokenBudget: number;
    kind: string;
  }): Promise<{ productive: boolean }>;
  /** Re-indexes available skills after a listing event. */
  refreshSkillIndex(): Promise<{ indexed: number }>;
}

export interface DispatchOutcome {
  readonly eventId: string | number;
  readonly eventType: string;
  readonly handled: boolean;
  readonly detail?: string;
}

export class EventDispatcher {
  constructor(private readonly deps: DispatcherDeps) {}

  /** Consumes a claimed batch; each event is reported before it is marked done. */
  async dispatchBatch(events: readonly QueuedEvent[]): Promise<DispatchOutcome[]> {
    const outcomes: DispatchOutcome[] = [];
    for (const event of events) {
      outcomes.push(await this.dispatchOne(event));
    }
    return outcomes;
  }

  async dispatchOne(event: QueuedEvent): Promise<DispatchOutcome> {
    try {
      const detail = await this.route(event);
      return {
        eventId: event.eventId,
        eventType: event.eventType,
        handled: true,
        ...(detail ? { detail } : {}),
      };
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err);
      this.deps.wsHub.publishAlert('TOAST_ERROR', {
        reason: this.deps.scrubber
          .scrub(`${event.eventType} handling failed: ${reason}`)
          .slice(0, 240),
        eventId: event.eventId,
      });
      // Reported as unhandled so the caller can decide to retry or dead-letter.
      return {
        eventId: event.eventId,
        eventType: event.eventType,
        handled: false,
        detail: reason.slice(0, 200),
      };
    }
  }


  /**
   * The chain fields a derived event must inherit.
   *
   * Every derivation goes one hop further along the same chain: the correlation id
   * is preserved and the depth increments. Passing these is what makes the
   * `max_hop_depth` breaker real — an event that keeps spawning events eventually
   * dies as a DEAD_LETTER instead of running forever.
   */
  private chainOf(event: QueuedEvent): { correlationId?: string; hopDepth: number } {
    return {
      ...(event.correlationId ? { correlationId: event.correlationId } : {}),
      hopDepth: (event.hopDepth ?? 0) + 1,
    };
  }

  private async route(event: QueuedEvent): Promise<string> {
    /*
     * While stopped, an event is recorded but not acted on.
     *
     * The queue kept delivering dispatches and review requests to a halted town, so
     * work restarted itself from events that were already queued when the owner
     * pressed stop. Returning a reason (not throwing) keeps the event out of the
     * dead-letter path — the spec wants it held, not discarded.
     */
    if (await isEmergencyStopped(this.deps.pool)) {
      return `town stopped (epoch ${String((await readEmergencyStop(this.deps.pool)).epoch)}); ${event.eventType} held`;
    }

    switch (event.eventType) {
      case 'TASK_DISPATCH':
        return this.onTaskDispatch(event);
      case 'QUOTA_RESTORED':
        return this.onQuotaRestored(event);
      case 'ZONE_SLOT_OPENED':
        return this.onZoneSlotOpened(event);
      case 'REVIEW_REQUEST':
        return this.onReviewRequest(event);
      case 'ZONE_JOB_FINISHED':
        return this.onZoneJobFinished(event);
      case 'USER_DIRECTIVE':
        return this.onUserDirective(event);
      case 'PERCEPTION_ALERT':
        return this.onPerceptionAlert(event);
      case 'SCHEDULE_DUE':
        return this.onScheduleDue(event);
      case 'SKILL_INDEX_REFRESH':
        return this.onSkillIndexRefresh(event);
      case 'NEXUS_CASCADE':
        return this.onNexusCascade(event);
      default:
        // Unknown types are surfaced, never silently dropped.
        this.deps.wsHub.publishVisual('EVENT_UNROUTED', {
          eventType: event.eventType,
          eventId: event.eventId,
        });
        return `unrouted event type: ${event.eventType}`;
    }
  }

  private async onTaskDispatch(event: QueuedEvent): Promise<string> {
    const taskId = String(event.payload['taskId'] ?? '');
    if (!taskId) return 'missing taskId';
    await this.deps.taskExecutor.runTask(taskId);
    return `ran task ${taskId}`;
  }

  private async onQuotaRestored(event: QueuedEvent): Promise<string> {
    // Quota restoration resumes whatever was parked on budget.
    const agentId = event.targetAgentId ?? '';
    const resumed = await this.deps.pool.query<{ task_id: string }>(
      `SELECT task_id FROM tasks
        WHERE status = 'QUEUED' AND assigned_agent_id = $1
        ORDER BY priority DESC, created_at ASC LIMIT 1`,
      [agentId],
    );
    const taskId = resumed.rows[0]?.task_id;
    if (!taskId) return `no queued task for ${agentId}`;

    await this.deps.eventQueue.enqueueEvent(this.deps.pool, {
      eventType: 'TASK_DISPATCH',
      targetAgentId: agentId,
      priority: 100,
      ...this.chainOf(event),
      payload: { taskId, fromQuotaRestore: true },
    });
    return `resumed task ${taskId}`;
  }

  private async onZoneSlotOpened(event: QueuedEvent): Promise<string> {
    const zoneId = String(event.payload['zoneId'] ?? '');
    const agentId = event.targetAgentId ?? '';
    const queued = await this.deps.pool.query<{ task_id: string }>(
      `SELECT task_id FROM tasks
        WHERE status = 'QUEUED' AND assigned_agent_id = $1
          AND ($2 = '' OR target_zone_id = $2)
        ORDER BY priority DESC, created_at ASC LIMIT 1`,
      [agentId, zoneId],
    );
    const taskId = queued.rows[0]?.task_id;
    if (!taskId) return `no queued task for ${agentId} in ${zoneId}`;

    await this.deps.taskExecutor.runTask(taskId);
    return `ran parked task ${taskId}`;
  }

  private async onReviewRequest(event: QueuedEvent): Promise<string> {
    const taskId = String(event.payload['taskId'] ?? '');
    if (!taskId) return 'missing taskId';
    const outcome = await this.deps.reviewerRunner.runReview(taskId);
    return `review ${outcome.verdict} -> ${outcome.status}`;
  }

  private async onZoneJobFinished(event: QueuedEvent): Promise<string> {
    const kind = String(event.payload['kind'] ?? '');
    const zoneId = String(event.payload['zoneId'] ?? '');

    // An L2 heal restart: stop the zone, then requeue the task that needed it.
    if (kind === 'HEAL_L2_RESTART') {
      await this.deps.supervisor.stopZone(zoneId, 'STOPPED');
      const taskId = String(event.payload['taskId'] ?? '');
      if (taskId) {
        /*
         * Terminal tasks are not revived.
         *
         * The update used to be unconditional, so an event already in flight could pull
         * an isolated task back into the queue and run it forever — the other half of
         * the 96-revival loop. The guard is here as well as in `heal()` because an
         * event enqueued before that fix can still be in the queue.
         */
        const revived = await this.deps.pool.query(
          `UPDATE tasks SET status = 'QUEUED'
            WHERE task_id = $1
              AND status NOT IN ('FAILED_ESCALATED', 'COMPLETED')
            RETURNING task_id`,
          [taskId],
        );
        if ((revived.rowCount ?? 0) === 0) {
          return `restarted zone ${zoneId}; task ${taskId} is terminal and was not revived`;
        }
        await this.deps.eventQueue.enqueueEvent(this.deps.pool, {
          eventType: 'TASK_DISPATCH',
          priority: 80,
          ...this.chainOf(event),
          payload: { taskId, fromL2Restart: true },
        });
      }
      return `restarted zone ${zoneId}`;
    }

    /*
     * A background job finished. The sender is `context.onAsyncJobExit`, which
     * emits `{ zoneId, jobId, exitCode, resultPreview }` — there is no taskId and
     * no `output` field. Reading those two names meant every real completion fell
     * through to "no actionable payload" and the task sat in WAITING_ASYNC until
     * the TTL expired: the callback was 100% dead.
     *
     * The task is found through the checkpoint's job reference instead, which is
     * what `register_async_job` wrote when the agent parked on it.
     */
    const jobId = String(event.payload['jobId'] ?? '');
    const output = this.deps.scrubber.scrub(
      String(event.payload['output'] ?? event.payload['resultPreview'] ?? ''),
    );
    const explicitTaskId = String(event.payload['taskId'] ?? '');

    let taskId = explicitTaskId;
    if (!taskId && jobId) {
      const found = await this.deps.pool.query<{ task_id: string }>(
        `SELECT tc.task_id
           FROM task_checkpoints tc
           JOIN tasks t ON t.task_id = tc.task_id
          WHERE tc.pending_async_job_ref = $1
            AND t.status = 'WAITING_ASYNC'
          ORDER BY tc.updated_at DESC
          LIMIT 1`,
        [jobId],
      );
      taskId = found.rows[0]?.task_id ?? '';
    }

    if (taskId) {
      if (output) {
        await this.deps.pool.query(
          `UPDATE task_checkpoints SET compacted_summary = COALESCE(compacted_summary, '') || $2
            WHERE task_id = $1 AND step_seq = (
              SELECT MAX(step_seq) FROM task_checkpoints WHERE task_id = $1
            )`,
          [taskId, `\n[async job output]\n${output.slice(0, 2000)}`],
        );
      }

      /*
       * The status has to move before the dispatch is enqueued: `runTask` only
       * accepts QUEUED and DISPATCHED, so a task still marked WAITING_ASYNC would
       * be skipped by the very event meant to wake it.
       */
      const resumed = await this.deps.pool.query<{ assigned_agent_id: string | null }>(
        `UPDATE tasks SET status = 'QUEUED'
          WHERE task_id = $1 AND status = 'WAITING_ASYNC'
          RETURNING assigned_agent_id`,
        [taskId],
      );
      await this.deps.pool.query(
        `UPDATE task_checkpoints SET pending_async_job_ref = NULL WHERE task_id = $1`,
        [taskId],
      );

      const agentId = resumed.rows[0]?.assigned_agent_id ?? event.targetAgentId ?? undefined;
      if (agentId) {
        await this.deps.pool.query(
          `UPDATE agents
              SET lifecycle_state = 'DISPATCHED',
                  waiting_for_zone_id = NULL,
                  queued_since = NULL
            WHERE agent_id = $1 AND active_task_id = $2`,
          [agentId, taskId],
        );
      }

      await this.deps.eventQueue.enqueueEvent(this.deps.pool, {
        eventType: 'TASK_DISPATCH',
        priority: 100,
        ...(agentId ? { targetAgentId: agentId } : {}),
        ...this.chainOf(event),
        payload: { taskId, fromAsyncJob: true, jobId, exitCode: event.payload['exitCode'] },
      });
      return `resumed ${taskId} after async job ${jobId}`;
    }

    return jobId ? `async job ${jobId} finished but no task is waiting on it` : 'no actionable payload';
  }

  private async onUserDirective(event: QueuedEvent): Promise<string> {
    const agentId = event.targetAgentId ?? '';
    const directiveText = this.deps.scrubber.scrub(
      String(event.payload['directiveText'] ?? event.payload['text'] ?? ''),
    );
    if (!directiveText) return 'empty directive';

    // An idle agent gets a high-priority task; a busy one keeps the directive in
    // its checkpoint for the next step boundary.
    const state = await this.deps.pool.query<{ lifecycle_state: string }>(
      `SELECT lifecycle_state FROM agents WHERE agent_id = $1`,
      [agentId],
    );
    const busy = state.rows[0]?.lifecycle_state === 'ACTIVE_STEP';

    /*
     * The busy case needs no write here.
     *
     * The chat route already appended this directive to
     * `task_checkpoints.pending_user_directives` inside the same transaction that
     * created the event, keyed by `messageSeq`. Writing it again from the
     * dispatcher was the duplicate: the agent read the same instruction twice at
     * the next step boundary. The route is the single writer; this branch only
     * reports that the directive waits.
     */
    if (busy) {
      return 'queued directive for next step';
    }

    const inserted = await this.deps.pool.query<{ task_id: string }>(
      `INSERT INTO tasks (title, target_zone_id, assigned_agent_id, status, priority, objective_spec)
       SELECT $1, current_zone_id, agent_id, 'QUEUED', 100, $2::jsonb
         FROM agents WHERE agent_id = $3
       RETURNING task_id`,
      [
        `主人指令：${directiveText.slice(0, 60)}`,
        JSON.stringify({ kind: 'USER_DIRECTIVE', directiveText }),
        agentId,
      ],
    );
    const taskId = inserted.rows[0]?.task_id;
    if (!taskId) return 'agent not found';

    const run = await this.deps.taskExecutor.runTask(taskId).then(
      () => ({ ok: true as const }),
      (err: unknown) => ({ ok: false as const, reason: err instanceof Error ? err.message : String(err) }),
    );

    /*
     * Without this the chat window waits forever.
     *
     * The SIDEBAND path replies with `CHAT_DONE` inline, but a DIRECTIVE goes
     * through the executor: the run finishes somewhere else and nothing ever
     * wrote the answer back, so the console showed the user's message and then
     * silence. The reply is read from the checkpoint the run left behind.
     *
     * A failed run is reported too, not swallowed: silence is indistinguishable
     * from a hang, and the operator needs to know which it was.
     */
    await this.replyToDirectiveChat(agentId, event, taskId, directiveText, run);

    return `created and ran directive task ${taskId}`;
  }

  /**
   * Writes the directive run's answer into the chat and tells the console.
   *
   * Best-effort at every step: a chat that cannot be updated must not fail the
   * event, because the work itself already succeeded and retrying the dispatch
   * would run it twice.
   */
  private async replyToDirectiveChat(
    agentId: string,
    event: QueuedEvent,
    taskId: string,
    directiveText: string,
    run: { ok?: boolean; reason?: string } | undefined,
  ): Promise<void> {
    let reply = '';
    try {
      const checkpoint = await this.deps.pool.query<{ compacted_summary: string | null }>(
        `SELECT compacted_summary FROM task_checkpoints
          WHERE task_id = $1 ORDER BY step_seq DESC LIMIT 1`,
        [taskId],
      );
      reply = (checkpoint.rows[0]?.compacted_summary ?? '').trim();
    } catch {
      // A missing checkpoint is not a failed run; the fallback below still answers.
    }

    if (!reply) {
      reply =
        run && run.ok === false
          ? `（指令已执行但未成功：${this.deps.scrubber.scrub(String(run.reason ?? '未知原因')).slice(0, 300)}）`
          : `（指令已执行：${directiveText.slice(0, 120)}）`;
    }

    try {
      await this.deps.pool.query(
        `INSERT INTO agent_chat_messages (agent_id, sender_type, chat_mode, content, attachments_json)
         VALUES ($1, 'AGENT', 'DIRECTIVE', $2, '[]'::jsonb)`,
        [agentId, reply.slice(0, 16000)],
      );
    } catch {
      // The console frame below still carries the answer even if the row failed.
    }

    this.deps.wsHub.publishChat('CHAT_DONE', {
      agentId,
      mode: 'DIRECTIVE',
      taskId,
      messageSeq: event.payload['messageSeq'],
      message: reply.slice(0, 4000),
    });
  }

  private async onPerceptionAlert(event: QueuedEvent): Promise<string> {
    const wrapped = String(event.payload['wrappedText'] ?? '');
    const deviceId = String(event.payload['deviceId'] ?? '');
    const category = String(event.payload['category'] ?? 'SENSOR');

    /*
     * The rule engine already wrapped the payload; make sure of it here too,
     * because the handler is also reachable from an event inserted by another
     * path and an unwrapped payload would reach the model as instructions.
     */
    const guarded =
      wrapped.includes('<UNTRUSTED_SENSOR_DATA>')
        ? wrapped
        : `<UNTRUSTED_SENSOR_DATA>\n${wrapped}\n</UNTRUSTED_SENSOR_DATA>`;

    const triage = await triagePerceptionAlert(
      { pool: this.deps.pool, scrubber: this.deps.scrubber, wsHub: this.deps.wsHub, ...(this.deps.modelRouter ? { modelRouter: this.deps.modelRouter } : {}) },
      { deviceId, category, wrappedText: guarded, plainText: wrapped },
    );

    // The activation log records the triage, not just the arrival: a row that says
    // "COMPLETED" without saying what was decided is the quiet no-op this replaced.
    await writeActivation(this.deps.pool, {
      agentId: 'sentinel',
      agentRole: 'SENTINEL',
      wakeupSource: 'PERCEPTION_ALERT',
      zoneId: 'zone.perception',
      plane: 'ACTION',
      summary: triage.reason.slice(0, 400),
      status: triage.duplicate ? 'SKIPPED_DUPLICATE' : 'COMPLETED',
      // The triage itself may call a model; its usage is reported through the same fields.
      metrics: metricsFromUsage(
        (triage as { usage?: unknown }).usage,
        Number((triage as { durationMs?: number }).durationMs ?? 0),
      ),
    });

    return triage.reason;
  }

  private async onScheduleDue(event: QueuedEvent): Promise<string> {
    const scheduleId = String(event.payload['scheduleId'] ?? '');
    const agentId = event.targetAgentId ?? '';
    const zoneId = String(event.payload['zoneId'] ?? '');
    const wakeReason = String(event.payload['wakeReason'] ?? 'scheduled wake');
    const budget = Number(event.payload['perRunTokenBudget'] ?? 50_000);
    const kind = String(event.payload['scheduleKind'] ?? 'AI_SELF_TIMER');

    const result = await this.deps.runScheduledWake({
      agentId,
      zoneId,
      wakeReason,
      tokenBudget: budget,
      kind,
    });

    // This is the only place that knows whether the wake produced anything, so
    // it is the only place the no-op streak may be updated.
    if (scheduleId) {
      await this.deps.markScheduleOutcome(scheduleId, result.productive);
    }
    return `wake ${result.productive ? 'productive' : 'noop'}`;
  }

  private async onSkillIndexRefresh(_event: QueuedEvent): Promise<string> {
    const refreshed = await this.deps.refreshSkillIndex();
    await writeActivation(this.deps.pool, {
      agentId: 'curator',
      agentRole: 'CURATOR',
      wakeupSource: 'SKILL_INDEX_REFRESH',
      zoneId: 'zone.library',
      plane: 'ACTION',
      summary: `indexed ${refreshed.indexed} skills`,
      status: 'COMPLETED',
      metrics: noModelMetrics(),
    });
    return `indexed ${refreshed.indexed} skills`;
  }

  private async onNexusCascade(event: QueuedEvent): Promise<string> {
    const nodeId = String(event.payload['nodeId'] ?? '');
    if (this.deps.nexus.probeNode) {
      await this.deps.nexus.probeNode(nodeId);
    }
    this.deps.wsHub.publishVisual('CIRCUIT_TRAFFIC', {
      roads: [{ roadKey: String(event.payload['roadKey'] ?? nodeId), intensity: 1 }],
    });
    return `cascaded ${nodeId}`;
  }
}
