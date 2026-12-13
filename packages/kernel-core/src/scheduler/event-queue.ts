import { randomUUID } from 'node:crypto';
import {
  cfg,
} from '@ai-town/shared-types';
import type { Notification, Pool, PoolClient } from 'pg';
import { withTransaction } from '../db/pool.js';
import { AgentLifecycleService, type PgQueryable } from '../fsm/state-machine.js';
import {
  COALESCE_WINDOW_MS,
  isHopDepthBreakerTripped,
  isUrgentBypass,
  MAX_DELIVERY_ATTEMPTS,
  MAX_HOP_DEPTH,
  TOWN_EVENTS_CHANNEL,
  type DeadLetterAlert,
  type EnqueueEventInput,
  type EnqueueEventResult,
  type EventQueueSchedulerOptions,
  type EventQueueStatus,
  type OrphanRecoveryResult,
  type QueuedEventRecord,
} from './types.js';

interface EventQueueRow {
  event_id: string | number;
  event_type: string;
  target_agent_id: string | null;
  coalesce_key: string | null;
  correlation_id: string;
  hop_depth: number;
  priority: number;
  payload_json: Record<string, unknown> | null;
  status: EventQueueStatus;
  available_at: Date | string;
  processed_at: Date | string | null;
  created_at: Date | string;
  claim_generation?: number | string | null;
}

function toDate(val: Date | string): Date {
  return val instanceof Date ? val : new Date(val);
}

function mapEventRow(row: EventQueueRow): QueuedEventRecord {
  return {
    eventId: Number(row.event_id),
    eventType: row.event_type,
    targetAgentId: row.target_agent_id,
    coalesceKey: row.coalesce_key,
    correlationId: row.correlation_id,
    hopDepth: Number(row.hop_depth),
    priority: Number(row.priority),
    payload: row.payload_json ?? {},
    status: row.status,
    availableAt: toDate(row.available_at),
    processedAt: row.processed_at ? toDate(row.processed_at) : null,
    createdAt: toDate(row.created_at),
    ...(row.claim_generation === undefined || row.claim_generation === null
      ? {}
      : { claimGeneration: Number(row.claim_generation) }),
  };
}

/**
 * PostgreSQL-backed transactional event queue with 3000ms coalesce window,
 * hop-depth circuit breaker, `FOR UPDATE SKIP LOCKED` batch claiming,
 * `LISTEN town_events` + 1s fallback polling, and orphan task recovery.
 */
export class EventQueueScheduler {
  private readonly maxHopDepth: number;
  private readonly coalesceWindowMs: number;
  private readonly pollIntervalMs: number;
  /** Delivery attempts before an unhandleable event is dead-lettered. */
  private readonly maxDeliveryAttempts: number;
  private readonly onDeadLetterAlert?: (alert: DeadLetterAlert) => void | Promise<void>;

  private listenClient: PoolClient | null = null;
  private pollTimer: NodeJS.Timeout | null = null;
  private running = false;
  private draining = false;
  /** Last drain failure, for diagnostics; a failure never stops the queue. */
  private lastDrainError: string | null = null;
  /** Identifies this process in `claim_owner`, for diagnosing a lost claim. */
  private readonly consumerId = `${process.pid}-${Math.random().toString(36).slice(2, 8)}`;

  private drainQueued = false;

  constructor(options: EventQueueSchedulerOptions = {}) {
    this.maxHopDepth = options.maxHopDepth ?? MAX_HOP_DEPTH;
    this.coalesceWindowMs = options.coalesceWindowMs ?? COALESCE_WINDOW_MS;
    this.pollIntervalMs = options.pollIntervalMs ?? 1000;
    this.maxDeliveryAttempts = options.maxDeliveryAttempts ?? MAX_DELIVERY_ATTEMPTS;
    this.onDeadLetterAlert = options.onDeadLetterAlert;
  }

  /**
   * Atomically enqueue an event on the caller's transaction client or pool.
   */
  async enqueueEvent(
    client: PgQueryable,
    input: EnqueueEventInput,
  ): Promise<EnqueueEventResult> {
    const hopDepth = input.hopDepth ?? 0;
    const priority = input.priority ?? 50;
    const correlationId = input.correlationId ?? randomUUID();
    const payload = input.payload ?? {};
    const targetAgentId = input.targetAgentId ?? null;
    const coalesceKey = input.coalesceKey ?? null;
    const availableAt = input.availableAt ?? null;

    if (isHopDepthBreakerTripped(hopDepth, this.maxHopDepth)) {
      return this.writeDeadLetterOnBreaker(
        client,
        input,
        targetAgentId,
        coalesceKey,
        correlationId,
        hopDepth,
        priority,
        payload,
        availableAt,
      );
    }

    const bypassCoalesce = isUrgentBypass(input);
    if (!bypassCoalesce && targetAgentId && coalesceKey) {
      const coalescedId = await this.tryCoalescePending(
        client,
        targetAgentId,
        coalesceKey,
        priority,
        payload,
        availableAt,
      );
      if (coalescedId !== null) {
        await client.query(`SELECT pg_notify($1, $2)`, [
          TOWN_EVENTS_CHANNEL,
          JSON.stringify({ kind: 'COALESCED', eventId: coalescedId, eventType: input.eventType }),
        ]);
        return {
          eventId: coalescedId,
          correlationId,
          enqueued: true,
          coalesced: true,
          deadLettered: false,
        };
      }
    }

    const insertRes = await client.query<{ event_id: string | number }>(
      `INSERT INTO event_queue (
         event_type, target_agent_id, coalesce_key, correlation_id,
         hop_depth, priority, payload_json, status, available_at
       ) VALUES ($1, $2, $3, $4::uuid, $5, $6, $7::jsonb, 'PENDING', COALESCE($8, NOW()))
       RETURNING event_id`,
      [
        input.eventType,
        targetAgentId,
        coalesceKey,
        correlationId,
        hopDepth,
        priority,
        JSON.stringify(payload),
        availableAt,
      ],
    );
    const eventId = Number(insertRes.rows[0]!.event_id);
    await client.query(`SELECT pg_notify($1, $2)`, [
      TOWN_EVENTS_CHANNEL,
      JSON.stringify({ kind: 'ENQUEUED', eventId, eventType: input.eventType }),
    ]);

    return {
      eventId,
      correlationId,
      enqueued: true,
      coalesced: false,
      deadLettered: false,
    };
  }

  private async writeDeadLetterOnBreaker(
    client: PgQueryable,
    input: EnqueueEventInput,
    targetAgentId: string | null,
    coalesceKey: string | null,
    correlationId: string,
    hopDepth: number,
    priority: number,
    payload: Record<string, unknown>,
    availableAt: Date | null,
  ): Promise<EnqueueEventResult> {
    const deadRes = await client.query<{ event_id: string | number }>(
      `INSERT INTO event_queue (
         event_type, target_agent_id, coalesce_key, correlation_id,
         hop_depth, priority, payload_json, status, available_at, processed_at
       ) VALUES ($1, $2, $3, $4::uuid, $5, $6, $7::jsonb, 'DEAD_LETTER', COALESCE($8, NOW()), NOW())
       RETURNING event_id`,
      [
        input.eventType,
        targetAgentId,
        coalesceKey,
        correlationId,
        hopDepth,
        priority,
        JSON.stringify({
          ...payload,
          deadLetterReason: 'MAX_HOP_DEPTH_EXCEEDED',
          maxHopDepth: this.maxHopDepth,
        }),
        availableAt,
      ],
    );
    const eventId = Number(deadRes.rows[0]!.event_id);
    const alert: DeadLetterAlert = {
      eventId,
      eventType: input.eventType,
      targetAgentId,
      correlationId,
      hopDepth,
      maxHopDepth: this.maxHopDepth,
      reason: `Hop depth ${hopDepth} exceeded max_hop_depth (${this.maxHopDepth})`,
    };
    await client.query(`SELECT pg_notify($1, $2)`, [
      TOWN_EVENTS_CHANNEL,
      JSON.stringify({ kind: 'DEAD_LETTER_ALERT', ...alert }),
    ]);
    if (this.onDeadLetterAlert) {
      await this.onDeadLetterAlert(alert);
    }
    return {
      eventId,
      correlationId,
      enqueued: false,
      coalesced: false,
      deadLettered: true,
      reason: 'MAX_HOP_DEPTH_EXCEEDED',
    };
  }

  private async tryCoalescePending(
    client: PgQueryable,
    targetAgentId: string,
    coalesceKey: string,
    priority: number,
    payload: Record<string, unknown>,
    availableAt: Date | null,
  ): Promise<number | null> {
    const existingRes = await client.query<{
      event_id: string | number;
      payload_json: Record<string, unknown> | null;
    }>(
      `SELECT event_id, payload_json
       FROM event_queue
       WHERE status = 'PENDING'
         AND target_agent_id = $1
         AND coalesce_key = $2
         AND created_at >= clock_timestamp() - ($3 * INTERVAL '1 millisecond')
       ORDER BY event_id DESC
       LIMIT 1
       FOR UPDATE`,
      [targetAgentId, coalesceKey, this.coalesceWindowMs],
    );
    const existing = existingRes.rows[0];
    if (!existing) {
      return null;
    }

    const eventId = Number(existing.event_id);
    const mergedPayload = { ...(existing.payload_json ?? {}), ...payload };
    await client.query(
      `UPDATE event_queue
       SET payload_json = $2::jsonb,
           priority = GREATEST(priority, $3),
           available_at = LEAST(available_at, COALESCE($4, NOW()))
       WHERE event_id = $1`,
      [eventId, JSON.stringify(mergedPayload), priority, availableAt],
    );
    return eventId;
  }

  /**
   * Claim up to `limit` due pending events atomically using `FOR UPDATE SKIP LOCKED`.
   */
  async claimPendingBatch(
    pool: PgQueryable,
    limit: number = 20,
  ): Promise<QueuedEventRecord[]> {
    /*
     * The claim stamps the time and bumps the generation. `claimed_at` is what the
     * staleness sweep measures against; the generation lets a late `markDone` from an
     * older claim be rejected instead of closing a row a newer claimant owns.
     */
    const res = await pool.query<EventQueueRow>(
      `WITH claimed AS (
         SELECT event_id
         FROM event_queue
         WHERE status = 'PENDING'
           AND available_at <= clock_timestamp()
         ORDER BY priority DESC, event_id ASC
         FOR UPDATE SKIP LOCKED
         LIMIT $1
       )
       UPDATE event_queue eq
       SET status = 'PROCESSING',
           claimed_at = clock_timestamp(),
           claim_owner = $2,
           claim_generation = eq.claim_generation + 1
       FROM claimed
       WHERE eq.event_id = claimed.event_id
       RETURNING eq.event_id, eq.event_type, eq.target_agent_id, eq.coalesce_key,
                 eq.correlation_id, eq.hop_depth, eq.priority, eq.payload_json,
                 eq.status, eq.available_at, eq.processed_at, eq.created_at,
                 eq.claim_generation`,
      [limit, this.consumerId],
    );

    return res.rows
      .map(mapEventRow)
      .sort((a, b) => (b.priority !== a.priority ? b.priority - a.priority : a.eventId - b.eventId));
  }

  /**
   * Completes an event, but only for the claim generation that owns it.
   *
   * `generation` is optional so an un-upgraded caller keeps working; when supplied,
   * a row already re-claimed by a newer generation is left alone and the caller is
   * told so — the spec's "an old process may only append observation, never overwrite
   * the current result".
   */
  async markDone(client: PgQueryable, eventId: number, generation?: number): Promise<boolean> {
    const res = await client.query(
      `UPDATE event_queue
          SET status = 'DONE', processed_at = NOW()
        WHERE event_id = $1
          AND ($2::int IS NULL OR claim_generation = $2)`,
      [eventId, generation ?? null],
    );
    return (res.rowCount ?? 0) > 0;
  }

  async markDeadLetter(client: PgQueryable, eventId: number, reason?: string): Promise<void> {
    await client.query(
      `UPDATE event_queue
       SET status = 'DEAD_LETTER',
           processed_at = NOW(),
           payload_json = CASE
             WHEN $2::text IS NULL THEN payload_json
             ELSE payload_json || jsonb_build_object('deadLetterReason', $2::text)
           END
       WHERE event_id = $1`,
      [eventId, reason ?? null],
    );
  }

  /**
   * Returns a failed event to the queue, or dead-letters it once it has failed
   * `maxAttempts` times.
   *
   * The handler reports failure by returning `handled: false` rather than by
   * throwing, so the drain loop needs an explicit step here — marking the batch
   * done unconditionally would record success for work that never ran. The
   * attempt count lives in the payload because the table has no column for it and
   * a migration is not worth one counter.
   *
   * Returns `true` when the event was re-queued, `false` when it was dead-lettered.
   */
  async retryOrDeadLetter(
    client: PgQueryable,
    eventId: number,
    reason: string,
    maxAttempts: number = this.maxDeliveryAttempts,
  ): Promise<boolean> {
    const current = await client.query<{ attempts: number }>(
      `SELECT COALESCE((payload_json->>'attempts')::int, 0) AS attempts
         FROM event_queue WHERE event_id = $1`,
      [eventId],
    );
    const attempts = Number(current.rows[0]?.attempts ?? 0) + 1;

    if (attempts >= maxAttempts) {
      await client.query(
        `UPDATE event_queue
            SET status = 'DEAD_LETTER',
                processed_at = NOW(),
                payload_json = payload_json || jsonb_build_object(
                  'deadLetterReason', $2::text,
                  'attempts', $3::int
                )
          WHERE event_id = $1`,
        [eventId, `retry exhausted after ${String(attempts)}: ${reason}`.slice(0, 400), attempts],
      );
      return false;
    }

    /*
     * A short, growing backoff instead of an immediate retry: the failure is
     * usually a downstream service that needs a moment (a model that just rate
     * limited, a zone still starting), and retrying in the same millisecond would
     * burn all the attempts before that moment arrives.
     */
    const backoffSec = Math.min(60, Math.pow(2, attempts - 1));
    await client.query(
      `UPDATE event_queue
          SET status = 'PENDING',
              available_at = clock_timestamp() + ($3 * INTERVAL '1 second'),
              payload_json = payload_json || jsonb_build_object(
                'attempts', $4::int,
                'lastFailure', $2::text
              )
        WHERE event_id = $1`,
      [eventId, reason.slice(0, 400), backoffSec, attempts],
    );
    return true;
  }

  /**
   * Recover agents stuck in `ACTIVE_STEP` after a server crash whose leases expired,
   * transitioning them through `WAITING_ASYNC -> DISPATCHED` (priority 100) and
   * enqueueing checkpoint-backed recovery events.
   */
  async recoverOrphanedTasks(
    pool: Pool,
    lifecycleService: AgentLifecycleService = new AgentLifecycleService(),
    staleProcessingSec: number = 300,
  ): Promise<OrphanRecoveryResult> {
    return withTransaction(pool, async (client) => {
      const expiredLeaseRes = await client.query<{ lease_id: string }>(
        `UPDATE zone_leases
         SET released_at = NOW()
         WHERE released_at IS NULL
           AND expires_at <= NOW()
         RETURNING lease_id`,
      );

      const requeueRes = await client.query<{ event_id: string | number }>(
        `UPDATE event_queue
         SET status = 'PENDING', available_at = NOW()
         WHERE status = 'PROCESSING'
           AND created_at <= NOW() - ($1 * INTERVAL '1 second')
         RETURNING event_id`,
        [staleProcessingSec],
      );

      const orphanRes = await client.query<{
        agent_id: string;
        active_task_id: string | null;
        pinned_zone_id: string | null;
        current_zone_id: string;
        last_step_idempotency: string | null;
        step_seq: number | null;
      }>(
        `SELECT a.agent_id, a.active_task_id, a.pinned_zone_id, a.current_zone_id,
                tc.last_step_idempotency::text AS last_step_idempotency,
                tc.step_seq
         FROM agents a
         LEFT JOIN task_checkpoints tc ON tc.task_id = a.active_task_id
         WHERE a.lifecycle_state = 'ACTIVE_STEP'
           AND NOT EXISTS (
             SELECT 1 FROM zone_leases zl
             WHERE zl.agent_id = a.agent_id
               AND zl.plane = 'ACTION'
               AND zl.lease_mode = 'ACTIVE_INTERACTIVE'
               AND zl.released_at IS NULL
               AND zl.expires_at > NOW()
           )
         FOR UPDATE OF a`,
      );

      const recoveredAgents: string[] = [];
      for (const row of orphanRes.rows) {
        const targetZoneId = row.pinned_zone_id ?? row.current_zone_id;
        await lifecycleService.transition(client, row.agent_id, 'WAITING_ASYNC', {
          targetZoneId,
        });
        await lifecycleService.transition(client, row.agent_id, 'DISPATCHED', {
          targetZoneId,
        });

        await this.enqueueEvent(client, {
          eventType: 'TASK_DISPATCH',
          targetAgentId: row.agent_id,
          priority: cfg('wakeup.resume_priority_score'),
          urgent: true,
          payload: {
            orphanRecovery: true,
            taskId: row.active_task_id,
            targetZoneId,
            checkpointStepSeq: row.step_seq ?? 0,
            lastStepIdempotency: row.last_step_idempotency,
          },
        });
        recoveredAgents.push(row.agent_id);
      }

      return {
        recoveredAgents,
        releasedLeases: expiredLeaseRes.rowCount ?? 0,
        requeuedProcessingEvents: requeueRes.rowCount ?? 0,
      };
    });
  }

  /**
   * Start `LISTEN town_events` + 1000ms fallback poll loop.
   */
  async start(
    pool: Pool,
    handler: (events: QueuedEventRecord[]) => Promise<void>,
  ): Promise<void> {
    if (this.running) {
      return;
    }
    this.running = true;

    const client = await pool.connect();
    this.listenClient = client;

    const triggerDrain = (): void => {
      void this.drainSafely(pool, handler);
    };

    client.on('notification', (msg: Notification) => {
      if (msg.channel === TOWN_EVENTS_CHANNEL) {
        triggerDrain();
      }
    });
    client.on('error', () => {
      // Fallback poll continues and will handle steady-state drainage.
    });

    await client.query(`LISTEN ${TOWN_EVENTS_CHANNEL}`);
    this.pollTimer = setInterval(triggerDrain, this.pollIntervalMs);
    triggerDrain();
  }

  async stop(): Promise<void> {
    this.running = false;
    if (this.pollTimer) {
      clearInterval(this.pollTimer);
      this.pollTimer = null;
    }
    if (this.listenClient) {
      const client = this.listenClient;
      this.listenClient = null;
      try {
        await client.query(`UNLISTEN ${TOWN_EVENTS_CHANNEL}`);
      } catch {
        // Ignore errors during shutdown.
      } finally {
        client.release();
      }
    }
  }

  /**
   * One drain pass, never rejecting.
   *
   * `triggerDrain` calls this with `void`, and Node 24 treats an unhandled
   * rejection as fatal (`--unhandled-rejections=throw`). A single transient DB error
   * inside `claimPendingBatch`/`markDone` therefore killed the server process.
   * The queue already has a fallback poll, so a failed pass is reported and retried
   * on the next tick instead of taking the process down.
   */
  private async drainSafely(
    pool: Pool,
    handler: (events: QueuedEventRecord[]) => Promise<void>,
  ): Promise<void> {
    try {
      await this.drain(pool, handler);
    } catch (err) {
      this.lastDrainError = err instanceof Error ? err.message : String(err);
      console.error('[event-queue] drain failed: ' + this.lastDrainError);
    }
  }

  private async drain(
    pool: Pool,
    handler: (events: QueuedEventRecord[]) => Promise<void>,
  ): Promise<void> {
    if (!this.running) {
      return;
    }
    if (this.draining) {
      this.drainQueued = true;
      return;
    }

    this.draining = true;
    try {
      do {
        this.drainQueued = false;
        const batch = await this.claimPendingBatch(pool, 20);
        if (batch.length === 0) {
          break;
        }
        await handler(batch);
        this.drainQueued = batch.length === 20 || this.drainQueued;
      } while (this.running && this.drainQueued);
    } finally {
      this.draining = false;
    }
  }
}
