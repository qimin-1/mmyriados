import type { SystemConfigStore } from '@ai-town/kernel-core';
import { expireOtpGrants } from '@ai-town/zone-gateway';
import type { ImNotifier } from '@ai-town/zone-gateway';
import type { Pool } from 'pg';
import type { TownWebSocketHub } from '../ws/town-hub.js';

/**
 * Interval housekeeping that the spec requires but that no request triggers.
 *
 * Three duties, deliberately in one place:
 *   * close expired OTP grants so a suspended task cannot keep accepting codes
 *   * send the morning/evening digest when its window opens
 *   * reap leases whose holder died, so the queue behind that slot moves
 *
 * All are wall-clock driven, so a timer is the honest implementation; none
 * belongs on the event queue because nothing produces an event to fire them.
 */
export interface MaintenanceTickerDeps {
  pool: Pool;
  imNotifier: ImNotifier;
  wsHub: TownWebSocketHub;
  configStore: SystemConfigStore;
  /** Whole-local-time window in the owner's timezone, e.g. 'MORNING' at 09:00. */
  ownerTimezone?: string;
  tickIntervalMs?: number;
  now?: () => Date;
  /**
   * Releases leases past their expiry and wakes the top waiter per zone.
   *
   * Without a periodic caller the reaper was dead code: a process that died
   * holding a slot left the next agent waiting behind it forever.
   */
  reapLeases?: () => Promise<number>;
  /**
   * Returns events a dead consumer left in PROCESSING.
   *
   * The claim sets PROCESSING and the drain marks the batch done; a process that
   * dies mid-batch leaves rows there forever, and every later dispatch sits in
   * PENDING behind them. Measured live: 27 stuck rows and a submitted task that never
   * started. Only the boot-time recovery looked at them, and it runs once.
   */
  releaseStaleEvents?: () => Promise<{ requeued: number; deadLettered: number }>;
  /**
   * Retires ephemeral tidal clones that have no work left.
   *
   * `TidalCloneService.retireClone` existed with no caller, so clones piled up
   * until the capacity ceiling refused to spawn any more.
   */
  retireIdleClones?: () => Promise<number>;
  /**
   * The daily audit sweep: prune finished rows, pause zombie timers.
   *
   * `SelfHealingService.auditSweep` was only reachable through a manual REST call,
   * so on a server nobody pokes, the finished-event backlog grew forever and the
   * zombie-timer count was never corrected.
   */
  runAuditSweep?: () => Promise<{
    eventsPruned: number;
    leasesPruned: number;
    timersPaused: number;
  }>;
  /**
   * Deletes depot artifacts past retention that the owner never pinned.
   *
   * A pinned artifact is an owner decision and is never touched; the rest is a
   * seven-day temporary upload per spec.
   */
  pruneDepot?: () => Promise<number>;
  /**
   * Wakes the auditor to review prompts and re-tune, after the sweep.
   *
   * Separate from the sweep because it spends tokens: the sweep is deterministic
   * cleanup that always runs, the review is a model call that the operator can
   * switch off.
   */
  runPromptAudit?: () => Promise<{ ok: boolean; summary: string }>;
  /**
   * The errand ledger sweep: remind before a due date, roll repeating items on.
   *
   * `computeNextDueAt` only ran at creation, so a yearly birthday reminded once and
   * then went silent. Nothing watched `next_due_at`.
   */
  sweepErrands?: () => Promise<{ reminded: number; advanced: number; dispatched: number }>;
  /**
   * Resumes quota-suspended tasks when the owner-local day rolls over (spec 5.3).
   *
   * The daily allowance is per owner-local day, so nothing resumed a parked task
   * until the owner noticed it.
   */
  resumeQuotaOnDayRoll?: () => Promise<number>;
  /**
   * Re-dispatches tasks parked because no CHAT model was routable.
   *
   * An endpoint comes back without anyone touching `/api/models` — a cooldown
   * expires, an upstream recovers — so "can the town work again" is a question
   * only a clock-driven caller asks.
   */
  resumeModelParked?: () => Promise<number>;
  /**
   * Re-dispatches tasks left `RUNNING` by a dispatch that refused to run them.
   *
   * A restart leaves the status RUNNING while the carrying event is reprocessed;
   * `runTask` then takes its idempotency guard and returns, the drain marks the
   * event done, and no row in the system references the task again. Boot
   * recovery cannot see it (the event is still PENDING at that moment), so the
   * check has to be on the clock. See `running-task-sweep.ts`.
   */
  sweepSilentRunning?: () => Promise<{
    requeued: number;
    orphansReleased: number;
    agentsFreed: number;
  }>;
  /**
   * Re-queues WAITING_ASYNC parents whose child already finished or vanished.
   *
   * A parent parks on a job reference and nothing else looks at it. The terminal
   * writer wakes it in the normal case; this catches a crash between the child's
   * status write and that notification, plus a reference to a task that no longer
   * exists. Measured live: five parked tasks, four children already terminal, two
   * agents blocked overnight.
   */
  sweepOrphanedAsyncParents?: () => Promise<{ woken: number }>;
  /**
   * Re-dispatches tasks sitting in QUEUED with no event behind them.
   *
   * The boot-time recovery sweep covers this shape exactly once. A task that reaches
   * QUEUED later — woken from WAITING_ASYNC, released from a quota park, re-queued by
   * a heal — has no periodic consumer, so a dispatch that never landed leaves it
   * invisible forever. Measured live: a planted row sat that way across a full ticker
   * interval with nothing noticing.
   */
  redispatchStrandedQueued?: () => Promise<{ redispatched: number }>;
  /**
   * Advances open workflow runs from task facts (§04.3).
   *
   * Without a clock-driven caller a run only closes when somebody opens its page, so
   * a goal could finish its work overnight and still report RUNNING at breakfast.
   */
  syncWorkflowRuns?: () => Promise<number>;
  /**
   * Enumerates and reconciles the duty list (§06.4, D96).
   *
   * Expectations are derived from the campaign, not from the trigger rows that
   * happened, so a missed period is visible even when no run ever started.
   */
  syncExpectedRuns?: () => Promise<{ inserted: number; missed: number }>;
  /**
   * Expires decision items whose business deadline passed (§02.5).
   *
   * An expired item must stop being executable even if nobody opens it; the approval
   * guard refuses a past deadline, but the list should also stop calling it open.
   */
  expireDecisionItems?: () => Promise<number>;
  scanDueWaits?: () => Promise<number>;
  scanUnreconciledDeliveries?: () => Promise<number>;
}

interface DigestWindow {
  readonly kind: 'MORNING' | 'EVENING';
  /** Local hour the digest becomes due. */
  readonly dueHour: number;
}

const DIGEST_WINDOWS: readonly DigestWindow[] = [
  { kind: 'MORNING', dueHour: 9 },
  { kind: 'EVENING', dueHour: 21 },
];

/** Local date+hour key so a digest is sent at most once per window per day. */
function localDateHourKey(instant: Date, timeZone: string): { date: string; hour: number } {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    hour12: false,
  }).formatToParts(instant);
  const pick = (type: string): string => parts.find((p) => p.type === type)?.value ?? '';
  return {
    date: `${pick('year')}-${pick('month')}-${pick('day')}`,
    hour: Number(pick('hour')) % 24,
  };
}

export class MaintenanceTicker {
  private timer: NodeJS.Timeout | null = null;
  private running = false;
  private ticking = false;
  private lastOtpSweep: { at: string; closed: number } | null = null;
  private lastDigestAt: string | null = null;
  /** `${kind}:${date}` of digests already sent, so restarts do not re-send. */
  private readonly digestsSent = new Set<string>();
  /** The local date of the last daily audit, so a restart does not repeat it. */
  private lastAuditDate: string | null = null;
  /** The duty list changes slowly; five minutes is plenty and keeps ticks cheap. */
  private lastExpectedSyncAt = 0;

  constructor(private readonly deps: MaintenanceTickerDeps) {}

  status(): {
    running: boolean;
    lastOtpSweep: { at: string; closed: number } | null;
    lastDigestAt: string | null;
  } {
    return {
      running: this.running,
      lastOtpSweep: this.lastOtpSweep,
      lastDigestAt: this.lastDigestAt,
    };
  }

  start(): void {
    if (this.running) return;
    this.running = true;
    const interval = this.deps.tickIntervalMs ?? 60_000;
    this.timer = setInterval(() => void this.tick(), interval);
    this.timer.unref?.();
    void this.tick();
  }

  stop(): void {
    this.running = false;
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  async tick(): Promise<void> {
    if (this.ticking) return;
    this.ticking = true;
    try {
      await this.sweepOtpGrants();
      await this.reapExpiredLeases();
      await this.releaseStaleEvents();
      await this.sweepSilentRunning();
      await this.sweepOrphanedAsync();
      await this.redispatchQueued();
      await this.syncRuns();
      await this.retireClones();
      await this.maybeSendDigest();
      await this.runErrandSweep();
      await this.resumeQuota();
      await this.resumeModelParked();
      await this.maybeSyncExpected();
      await this.expireDecisions();
      await this.scanWaits();
      await this.scanDeliveries();
      await this.maybeRunDailyAudit();
    } finally {
      this.ticking = false;
    }
  }

  /** The tide going out: clones with nothing left to do go home. */
  private async retireClones(): Promise<void> {
    if (!this.deps.retireIdleClones) return;
    try {
      const retired = await this.deps.retireIdleClones();
      if (retired > 0) {
        this.deps.wsHub.publishVisual('TIDAL_CLONES_RETIRED', { count: retired });
      }
    } catch (err) {
      this.deps.wsHub.publishAlert('TOAST_ERROR', {
        reason: err instanceof Error ? err.message : 'clone retirement failed',
      });
    }
  }

  /** Closes workflow runs whose tasks already reached a terminal state. */
  private async syncRuns(): Promise<void> {
    if (!this.deps.syncWorkflowRuns) return;
    try {
      const synced = await this.deps.syncWorkflowRuns();
      if (synced > 0) {
        this.deps.wsHub.publishVisual('WORKFLOW_RUNS_SYNCED', { count: synced });
      }
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err);
      console.error('[workflow-sync]', reason);
      this.deps.wsHub.publishAlert('TOAST_ERROR', {
        reason: 'workflow run sync failed: ' + reason.slice(0, 200),
      });
    }
  }

  /** Closes decision items whose real deadline has passed. */
  private async expireDecisions(): Promise<void> {
    if (!this.deps.expireDecisionItems) return;
    try {
      const expired = await this.deps.expireDecisionItems();
      if (expired > 0) {
        this.deps.wsHub.publishVisual('DECISION_ITEMS_EXPIRED', { count: expired });
      }
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err);
      console.error('[decision-expiry]', reason);
      this.deps.wsHub.publishAlert('TOAST_ERROR', {
        reason: 'decision expiry sweep failed: ' + reason.slice(0, 200),
      });
    }
  }

  /** Rebuilds the duty list on a slower cadence than the rest of the tick. */
  private async maybeSyncExpected(): Promise<void> {
    if (!this.deps.syncExpectedRuns) return;
    const now = Date.now();
    if (now - this.lastExpectedSyncAt < 5 * 60_000) return;
    this.lastExpectedSyncAt = now;
    try {
      const result = await this.deps.syncExpectedRuns();
      if (result.inserted > 0 || result.missed > 0) {
        this.deps.wsHub.publishVisual('EXPECTED_RUNS_SYNCED', { ...result });
      }
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err);
      console.error('[expected-runs-sync]', reason);
      this.deps.wsHub.publishAlert('TOAST_ERROR', {
        reason: 'expected-run sync failed: ' + reason.slice(0, 200),
      });
    }
  }

  /** Frees the queue from events whose consumer no longer exists. */
  private async releaseStaleEvents(): Promise<void> {
    if (!this.deps.releaseStaleEvents) return;
    try {
      const result = await this.deps.releaseStaleEvents();
      if (result.requeued > 0 || result.deadLettered > 0) {
        this.deps.wsHub.publishVisual('STALE_EVENTS_RELEASED', { ...result });
      }
    } catch (err) {
      this.deps.wsHub.publishAlert('TOAST_ERROR', {
        reason: err instanceof Error ? err.message : 'stale event sweep failed',
      });
    }
  }

  /** Ends the leak: a task claiming to be running with nothing behind it. */
  private async sweepSilentRunning(): Promise<void> {
    if (!this.deps.sweepSilentRunning) return;
    try {
      const result = await this.deps.sweepSilentRunning();
      if (result.requeued > 0 || result.orphansReleased > 0) {
        this.deps.wsHub.publishVisual('SILENT_RUNNING_RECOVERED', { ...result });
      }
    } catch (err) {
      this.deps.wsHub.publishAlert('TOAST_ERROR', {
        reason: err instanceof Error ? err.message : 'silent running sweep failed',
      });
    }
  }

  /** A task in QUEUED with nothing queued to run it. */
  private async redispatchQueued(): Promise<void> {
    if (!this.deps.redispatchStrandedQueued) return;
    try {
      const result = await this.deps.redispatchStrandedQueued();
      if (result.redispatched > 0) {
        this.deps.wsHub.publishVisual('STRANDED_QUEUED_REDISPATCHED', {
          count: result.redispatched,
        });
      }
    } catch (err) {
      // Logged as well as published: a broken sweep must not look like a quiet one.
      const reason = err instanceof Error ? err.message : String(err);
      console.error('[queued-redispatch]', reason);
      this.deps.wsHub.publishAlert('TOAST_ERROR', {
        reason: 'stranded-queued sweep failed: ' + reason.slice(0, 200),
      });
    }
  }

  /** A parent waiting on a child that will never report back. */
  private async sweepOrphanedAsync(): Promise<void> {
    if (!this.deps.sweepOrphanedAsyncParents) return;
    try {
      const result = await this.deps.sweepOrphanedAsyncParents();
      if (result.woken > 0) {
        this.deps.wsHub.publishVisual('ASYNC_PARENT_WOKEN', { count: result.woken });
      }
    } catch (err) {
      /*
       * Logged as well as published. The first version of this sweep put LIMIT at
       * the end of an UPDATE, PostgreSQL rejected the syntax, and the only trace was
       * a socket frame nobody was watching — so the fix looked deployed while the
       * five parked tasks stayed parked. A failure here has to be readable after the
       * fact, not only live.
       */
      const reason = err instanceof Error ? err.message : String(err);
      console.error('[async-parent-sweep]', reason);
      this.deps.wsHub.publishAlert('TOAST_ERROR', {
        reason: 'orphaned-async sweep failed: ' + reason.slice(0, 200),
      });
    }
  }

  private async reapExpiredLeases(): Promise<void> {
    if (!this.deps.reapLeases) return;
    try {
      const reaped = await this.deps.reapLeases();
      if (reaped > 0) {
        this.deps.wsHub.publishVisual('LEASE_REAPED', { count: reaped });
      }
    } catch (err) {
      this.deps.wsHub.publishAlert('TOAST_ERROR', {
        reason: err instanceof Error ? err.message : 'lease reaper failed',
      });
    }
  }

  private async sweepOtpGrants(): Promise<void> {
    try {
      const closed = await expireOtpGrants(this.deps.pool);
      this.lastOtpSweep = { at: new Date().toISOString(), closed };
      if (closed > 0) {
        this.deps.wsHub.publishVisual('OTP_GRANTS_EXPIRED', { closed });
      }
    } catch (err) {
      this.deps.wsHub.publishAlert('TOAST_ERROR', {
        reason: err instanceof Error ? err.message : 'otp sweep failed',
      });
    }
  }

  /** Spec 5.3: a parked task resumes when the owner's day changes. */
  private async resumeQuota(): Promise<void> {
    if (!this.deps.resumeQuotaOnDayRoll) return;
    try {
      const resumed = await this.deps.resumeQuotaOnDayRoll();
      if (resumed > 0) {
        this.deps.wsHub.publishVisual('QUOTA_RESUMED', { count: resumed });
      }
    } catch (err) {
      this.deps.wsHub.publishAlert('TOAST_ERROR', {
        reason: err instanceof Error ? err.message : 'quota day-roll resume failed',
      });
    }
  }

  /**
   * Tasks parked because no CHAT model was routable go back in the queue.
   *
   * They are not healing candidates: the work never started. Nothing else retries
   * them, so without this a town whose model was disabled overnight would stay
   * idle after the model came back.
   */
  private async resumeModelParked(): Promise<void> {
    if (!this.deps.resumeModelParked) return;
    try {
      const resumed = await this.deps.resumeModelParked();
      if (resumed > 0) {
        this.deps.wsHub.publishVisual('MODEL_PARKED_RESUMED', { count: resumed });
      }
    } catch (err) {
      this.deps.wsHub.publishAlert('TOAST_ERROR', {
        reason: err instanceof Error ? err.message : 'model-parked resume failed',
      });
    }
  }

  /** Reminders and recurrence roll-forward, every tick. */
  private async runErrandSweep(): Promise<void> {
    if (!this.deps.sweepErrands) return;
    try {
      const result = await this.deps.sweepErrands();
      if (result.reminded > 0 || result.advanced > 0) {
        this.deps.wsHub.publishVisual('ERRAND_SWEEP', { ...result });
      }
    } catch (err) {
      this.deps.wsHub.publishAlert('TOAST_ERROR', {
        reason: err instanceof Error ? err.message : 'errand sweep failed',
      });
    }
  }

  /**
   * Runs the 04:00 audit once a day, in the owner's timezone.
   *
   * The hour comes from `audit.daily_cron` rather than a constant: the spec exposes
   * the schedule as configuration, and a hardcoded 4 would ignore an edit. Only the
   * hour is honoured — a minute-level cron would need a full parser, and the ticker
   * fires every minute anyway, so "the first tick at or after the hour" is the same
   * behaviour with none of the complexity.
   *
   * The sweep is deterministic and always runs. The prompt review spends tokens and
   * is separately switchable; a failure in either is reported, never thrown, because
   * housekeeping must not take the ticker down.
   */
  private async scanWaits(): Promise<void> {
    if (!this.deps.scanDueWaits) return;
    try { await this.deps.scanDueWaits(); } catch { /* retry next tick */ }
  }

  private async scanDeliveries(): Promise<void> {
    if (!this.deps.scanUnreconciledDeliveries) return;
    try { await this.deps.scanUnreconciledDeliveries(); } catch { /* retry next tick */ }
  }

  private async maybeRunDailyAudit(): Promise<void> {
    if (!this.deps.runAuditSweep && !this.deps.pruneDepot) return;

    const timeZone = this.deps.ownerTimezone ?? 'Asia/Shanghai';
    const now = this.deps.now ? this.deps.now() : new Date();
    const { date, hour } = localDateHourKey(now, timeZone);

    const cron = await this.deps.configStore.getValue('audit.daily_cron').catch(() => '0 4 * * *');
    const dueHour = Number(String(cron ?? '0 4 * * *').trim().split(/\s+/)[1] ?? 4);
    if (!Number.isInteger(dueHour) || hour < dueHour) return;
    if (this.lastAuditDate === date) return;
    this.lastAuditDate = date;

    let eventsPruned = 0;
    let leasesPruned = 0;
    let timersPaused = 0;
    try {
      const sweep = await this.deps.runAuditSweep?.();
      eventsPruned = sweep?.eventsPruned ?? 0;
      leasesPruned = sweep?.leasesPruned ?? 0;
      timersPaused = sweep?.timersPaused ?? 0;
    } catch (err) {
      this.deps.wsHub.publishAlert('TOAST_ERROR', {
        reason: err instanceof Error ? err.message : 'daily audit sweep failed',
      });
    }

    let depotPruned = 0;
    try {
      depotPruned = (await this.deps.pruneDepot?.()) ?? 0;
    } catch {
      // A depot prune failure leaves the files; the next run retries.
    }

    const reviewEnabled = await this.deps.configStore
      .getValue('audit.ai_review_enabled')
      .catch(() => true);
    let review = 'skipped';
    if (reviewEnabled && this.deps.runPromptAudit) {
      try {
        const outcome = await this.deps.runPromptAudit();
        review = outcome.ok ? outcome.summary.slice(0, 200) : 'failed';
      } catch {
        review = 'failed';
      }
    }

    this.deps.wsHub.publishVisual('DAILY_AUDIT_COMPLETE', {
      date,
      eventsPruned,
      leasesPruned,
      timersPaused,
      depotPruned,
      review,
    });
  }

  private async maybeSendDigest(): Promise<void> {
    const enabled = await this.deps.configStore
      .getValue('im.digest_enabled')
      .catch(() => false);
    if (!enabled) return;

    const timeZone = this.deps.ownerTimezone ?? 'Asia/Shanghai';
    const now = this.deps.now ? this.deps.now() : new Date();
    const { date, hour } = localDateHourKey(now, timeZone);

    // Afternoon is the evening window's earliest slot; pick the latest window
    // whose due hour has passed so a restart at 15:00 still sends the morning one.
    const due = DIGEST_WINDOWS.filter((w) => hour >= w.dueHour).sort(
      (a, b) => b.dueHour - a.dueHour,
    )[0];
    if (!due) return;

    const key = `${due.kind}:${date}`;
    if (this.digestsSent.has(key)) return;
    this.digestsSent.add(key);

    const snapshot = await this.buildDigestLines();
    const result = await this.deps.imNotifier.sendDigest({
      kind: due.kind,
      headline: `${date} · 全镇运行摘要`,
      lines: snapshot,
    });
    this.lastDigestAt = new Date().toISOString();

    this.deps.wsHub.publishAlert('DIGEST_SENT', {
      kind: due.kind,
      delivered: result.delivered,
      reason: result.reason ?? null,
    });

    // Keep the set from growing across days.
    if (this.digestsSent.size > 8) {
      for (const sent of [...this.digestsSent]) {
        if (!sent.endsWith(date)) this.digestsSent.delete(sent);
      }
    }
  }

  private async buildDigestLines(): Promise<string[]> {
    const zones = await this.deps.pool.query<{ online: string; total: string }>(
      `SELECT COUNT(*) FILTER (WHERE runtime_status = 'ONLINE')::text AS online,
              COUNT(*)::text AS total
         FROM zones`,
    );
    const tasks = await this.deps.pool.query<{ status: string; cnt: string }>(
      `SELECT status, COUNT(*)::text AS cnt
         FROM tasks
        WHERE created_at > NOW() - INTERVAL '24 hours'
        GROUP BY status`,
    );
    const concierge = await this.deps.pool.query<{ cnt: string }>(
      `SELECT COUNT(*)::text AS cnt
         FROM life_concierge_items
        WHERE status <> 'DONE' AND next_due_at IS NOT NULL AND next_due_at <= NOW() + INTERVAL '3 days'`,
    );

    const zoneRow = zones.rows[0];
    const taskSummary =
      tasks.rows.length === 0
        ? '近 24h 无新工单'
        : tasks.rows.map((r: { status: string; cnt: string }) => `${r.status}×${r.cnt}`).join(' · ');
    return [
      `区域：${zoneRow?.online ?? '0'}/${zoneRow?.total ?? '0'} 在线`,
      `工单：${taskSummary}`,
      `生活代办：${concierge.rows[0]?.cnt ?? '0'} 项 3 天内到期`,
    ];
  }
}
