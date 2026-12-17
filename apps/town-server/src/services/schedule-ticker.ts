/**
 * Fires due agent schedules onto the event queue.
 *
 * One responsibility: turn `agent_schedules.next_run_at <= now` into events.
 * It does not run the wakeups itself — the event queue owns dispatch, retries and
 * dead-lettering, so there is exactly one execution path.
 */
import { isEmergencyStopped } from './emergency-stop.js';
import type { Pool } from 'pg';
import { nextCronRunAfter } from '@ai-town/kernel-core';
import type { TownWebSocketHub } from '../ws/town-hub.js';

export interface ScheduleTickerDeps {
  pool: Pool;
  wsHub: TownWebSocketHub;
  ownerTimezone?: string;
  tickIntervalMs?: number;
  /** No-op streak that triggers interval doubling (spec 2.4.4). */
  noopBackoffStreak?: number;
  /**
   * How late a due run may be before it counts as a misfire. The ticker wakes
   * every 30 seconds and the normal queue is asynchronous, so a two-minute grace
   * keeps ordinary jitter on the normal path.
   */
  misfireGraceMs?: number;
  /** Upper bound on how many missed occurrences one tick will replay. */
  maxMisfireOccurrences?: number;
  /** Injectable clock for deterministic tests. */
  now?: () => Date;
}

interface DueScheduleRow {
  schedule_id: string;
  schedule_kind: string;
  target_agent_id: string;
  zone_id: string;
  trigger_mode: string;
  cron_expr: string | null;
  base_interval_sec: number | null;
  current_backoff_factor: number;
  consecutive_noop_runs: number;
  runs_completed: number;
  max_runs: number | null;
  wake_reason: string;
  per_run_token_budget: string | number;
  next_run_at?: Date | string;
  version?: number;
  misfire?: string | null;
  timezone?: string | null;
}

type MisfirePolicy = 'SKIP' | 'RUN_LATEST' | 'RUN_ALL';

interface PlannedRun {
  readonly scheduleId: string;
  readonly version: number;
  readonly plannedAt: Date;
}

interface TickerClient {
  query(sql: string, params?: unknown[]): Promise<unknown>;
}

function normalizeMisfire(raw: string | null | undefined): MisfirePolicy {
  const value = String(raw ?? '').trim().toUpperCase();
  if (value === 'SKIP' || value === 'RUN_ALL') return value;
  return 'RUN_LATEST';
}

export class ScheduleTicker {
  private timer: NodeJS.Timeout | null = null;
  private running = false;
  private ticking = false;
  private lastTickAt: Date | null = null;
  private lastFired = 0;

  constructor(private readonly deps: ScheduleTickerDeps) {}

  status(): { running: boolean; lastTickAt: string | null; lastFired: number } {
    return {
      running: this.running,
      lastTickAt: this.lastTickAt?.toISOString() ?? null,
      lastFired: this.lastFired,
    };
  }

  start(): void {
    if (this.running) return;
    this.running = true;
    const interval = this.deps.tickIntervalMs ?? 30_000;
    this.timer = setInterval(() => void this.tick(), interval);
    // Do not hold the process open just for the ticker.
    this.timer.unref?.();
  }

  stop(): void {
    this.running = false;
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  private timeZoneFor(row: DueScheduleRow): string {
    return row.timezone?.trim() || this.deps.ownerTimezone || 'Asia/Shanghai';
  }

  /**
   * Every scheduled occurrence missed between next_run_at and now.
   *
   * `occurrences` is capped so one tick cannot queue unbounded work, but `total`
   * and `latest` always describe the real window: a RUN_LATEST schedule overdue by
   * more than the cap must still fire for the newest missed slot, not the oldest
   * one that happened to land inside the cap.
   */
  private missedOccurrences(
    row: DueScheduleRow,
    now: Date,
    cap: number,
  ): { occurrences: Date[]; latest: Date | null; total: number } {
    const due = row.next_run_at ? new Date(row.next_run_at) : null;
    if (!due || !Number.isFinite(due.getTime())) return { occurrences: [], latest: null, total: 0 };
    const dueMs = due.getTime();
    const nowMs = now.getTime();
    if (dueMs > nowMs) return { occurrences: [], latest: null, total: 0 };

    if (row.trigger_mode === 'DELAY_ONCE' || (!row.cron_expr && !row.base_interval_sec)) {
      return { occurrences: [due], latest: due, total: 1 };
    }

    if (!row.cron_expr && row.base_interval_sec) {
      const stepMs = Math.max(1, row.base_interval_sec) * 1000;
      const total = Math.floor((nowMs - dueMs) / stepMs) + 1;
      const latest = new Date(dueMs + (total - 1) * stepMs);
      const occurrences: Date[] = [];
      for (let i = 0; i < Math.min(total, cap); i += 1) {
        occurrences.push(new Date(dueMs + i * stepMs));
      }
      return { occurrences, latest, total };
    }

    const timeZone = this.timeZoneFor(row);
    const occurrences: Date[] = [];
    let total = 0;
    let latest: Date | null = null;
    let cursor = due;
    // Cron iteration is inherently stepwise; bound it against a broken expression.
    const hardCap = 200_000;
    while (cursor.getTime() <= nowMs) {
      total += 1;
      latest = cursor;
      if (occurrences.length < cap) occurrences.push(cursor);
      if (total >= hardCap) break;
      const next = nextCronRunAfter(row.cron_expr!, timeZone, cursor);
      if (!next || !Number.isFinite(next.getTime()) || next.getTime() <= cursor.getTime()) break;
      cursor = next;
    }
    return { occurrences, latest, total };
  }

  private async enqueueWake(
    client: TickerClient,
    row: DueScheduleRow,
    plannedAt: Date,
    coalesceKey: string,
    extra: Record<string, unknown> = {},
  ): Promise<void> {
    await client.query(
      `INSERT INTO event_queue
         (event_type, target_agent_id, coalesce_key, priority, payload_json)
       VALUES ('SCHEDULE_DUE', $1, $2, 60, $3::jsonb)`,
      [
        row.target_agent_id,
        coalesceKey,
        JSON.stringify({
          scheduleId: row.schedule_id,
          scheduleKind: row.schedule_kind,
          zoneId: row.zone_id,
          wakeReason: row.wake_reason,
          perRunTokenBudget: Number(row.per_run_token_budget),
          scheduledFor: plannedAt.toISOString(),
          ...extra,
        }),
      ],
    );
    await client.query('SELECT pg_notify($1, $2)', [
      'town_events',
      JSON.stringify({ type: 'SCHEDULE_DUE', scheduleId: row.schedule_id }),
    ]);
  }

  /** One pass over due schedules. Safe to call from a test or a route. */
  async tick(): Promise<number> {
    /*
     * A stopped town fires nothing.
     *
     * The ticker used to enqueue SCHEDULE_DUE regardless of the stop flag, so a
     * scheduled pulse re-woke a town the owner had deliberately halted. The dues are
     * not lost: `next_run_at` is left alone, so the tick after resume picks them up.
     */
    if (await isEmergencyStopped(this.deps.pool)) {
      return 0;
    }
    if (this.ticking) return 0;

    this.ticking = true;

    try {
      const client = await this.deps.pool.connect();
      let fired = 0;
      const now = this.deps.now ? this.deps.now() : new Date();
      const graceMs = Math.max(0, this.deps.misfireGraceMs ?? 120_000);
      const cap = Math.max(1, Math.trunc(this.deps.maxMisfireOccurrences ?? 100));
      const firedRuns: PlannedRun[] = [];
      const skippedRuns: PlannedRun[] = [];
      try {
        await client.query('BEGIN');
        // SKIP LOCKED keeps concurrent ticks from double-firing a schedule.
        const due = (await client.query(
          `SELECT schedule_id, schedule_kind, target_agent_id, zone_id,
                  trigger_mode, cron_expr, base_interval_sec,
                  current_backoff_factor, consecutive_noop_runs, runs_completed,
                  max_runs, wake_reason, per_run_token_budget, next_run_at,
                  COALESCE(version, 1) AS version, misfire, timezone
             FROM agent_schedules
            WHERE enabled = TRUE
              AND paused_by_zone = FALSE
              AND next_run_at <= NOW()
            ORDER BY next_run_at ASC
            LIMIT 50
              FOR UPDATE SKIP LOCKED`,
        )) as { rows: DueScheduleRow[] };

        for (const row of due.rows) {
          const version = Number(row.version ?? 1);
          const dueAt = row.next_run_at ? new Date(row.next_run_at) : null;
          const isMisfire =
            dueAt !== null &&
            Number.isFinite(dueAt.getTime()) &&
            now.getTime() - dueAt.getTime() > graceMs;

          if (!isMisfire) {
            // Normal due run: the wakeup itself is an event (one execution path).
            const plannedAt = dueAt && Number.isFinite(dueAt.getTime()) ? dueAt : now;
            await this.enqueueWake(client, row, plannedAt, `schedule:${row.schedule_id}`);
            firedRuns.push({ scheduleId: row.schedule_id, version, plannedAt });
            await this.advance(client, row, now, false);
            fired += 1;
            continue;
          }

          const missed = this.missedOccurrences(row, now, cap);
          const policy = normalizeMisfire(row.misfire);

          if (policy === 'SKIP') {
            /*
             * Missed occurrences are not delivered: advance straight to the next
             * future slot (or retire a once-only schedule) and leave an audit row so
             * the skip is visible in schedule history.
             */
            await this.advance(client, row, now, true);
            for (const plannedAt of missed.occurrences) {
              skippedRuns.push({ scheduleId: row.schedule_id, version, plannedAt });
            }
            continue;
          }

          if (policy === 'RUN_ALL') {
            const remaining =
              row.max_runs !== null
                ? Math.max(0, row.max_runs - row.runs_completed)
                : missed.occurrences.length;
            const occurrences = missed.occurrences.slice(0, Math.max(0, remaining));
            for (let i = 0; i < occurrences.length; i += 1) {
              const plannedAt = occurrences[i]!;
              await this.enqueueWake(
                client,
                row,
                plannedAt,
                `schedule:${row.schedule_id}:${plannedAt.toISOString()}`,
                {
                  misfirePolicy: 'RUN_ALL',
                  missedCount: missed.total,
                  occurrenceIndex: i + 1,
                },
              );
              firedRuns.push({ scheduleId: row.schedule_id, version, plannedAt });
              fired += 1;
            }
            if (occurrences.length > 0) {
              await this.advance(client, row, now, false);
            } else {
              await this.advance(client, row, now, true);
            }
            continue;
          }

          // RUN_LATEST: one wake now for the most recent missed occurrence.
          const latest = missed.latest ?? dueAt ?? now;
          await this.enqueueWake(client, row, latest, `schedule:${row.schedule_id}`, {
            misfirePolicy: 'RUN_LATEST',
            missedCount: missed.total,
          });
          firedRuns.push({ scheduleId: row.schedule_id, version, plannedAt: latest });
          await this.advance(client, row, now, false);
          fired += 1;
        }

        await client.query('COMMIT');
      } catch (err) {
        await client.query('ROLLBACK').catch(() => undefined);
        throw err;
      } finally {
        client.release();
      }

      for (const r of firedRuns) {
        await this.deps.pool
          .query(
            `INSERT INTO schedule_runs (schedule_id, schedule_rev, planned_at, status)
             VALUES ($1::uuid, $2, $3, 'STARTED')
             ON CONFLICT (schedule_id, planned_at) DO UPDATE SET status = 'STARTED'`,
            [r.scheduleId, r.version, r.plannedAt],
          )
          .catch(() => undefined);
      }
      for (const r of skippedRuns) {
        await this.deps.pool
          .query(
            `INSERT INTO schedule_runs (schedule_id, schedule_rev, planned_at, status)
             VALUES ($1::uuid, $2, $3, 'SKIPPED')
             ON CONFLICT (schedule_id, planned_at) DO UPDATE SET status = 'SKIPPED'`,
            [r.scheduleId, r.version, r.plannedAt],
          )
          .catch(() => undefined);
      }

      this.lastFired = fired;
      this.lastTickAt = now;
      if (fired > 0) {
        this.deps.wsHub.pushCyberPulse({
          kind: 'MATRIX',
          data: { lane: 'KERNEL', level: 'INFO', text: `schedules fired: ${fired}` },
        });
      }
      return fired;
    } catch (err) {
      // A failed tick must not kill the timer.
      this.deps.wsHub.publishAlert('TOAST_ERROR', {
        reason: err instanceof Error ? err.message : 'schedule tick failed',
      });
      return 0;
    } finally {
      this.ticking = false;
    }
  }

  /**
   * Advances `next_run_at`, or retires the schedule when it is done.
   *
   * `runs_completed` and `last_run_at` belong to the event consumer
   * (`recordRunOutcome`), which increments each delivered run exactly once. The
   * ticker used to increment them too, so a single cron firing was counted twice;
   * this write now owns only the schedule's next slot and enabled flag.
   */
  private async advance(
    client: TickerClient,
    row: DueScheduleRow,
    now: Date,
    skipped: boolean,
  ): Promise<void> {
    const reachedMax =
      row.max_runs !== null && row.runs_completed + (skipped ? 0 : 1) >= row.max_runs;

    if (row.trigger_mode === 'DELAY_ONCE' || reachedMax) {
      await client.query(
        `UPDATE agent_schedules
            SET enabled = FALSE
          WHERE schedule_id = $1`,
        [row.schedule_id],
      );
      return;
    }

    const timeZone = this.timeZoneFor(row);
    /*
     * The factor is READ here, not computed.
     *
     * It used to be doubled again from the column the consumer had already doubled,
     * and the two caps disagreed (16 here, 8 there), so the cadence collapsed faster
     * than the spec's 1,1,2,2,2,4 and the stored value oscillated. `schedule-wake`
     * is the single writer of `current_backoff_factor`; the ticker only applies it.
     */
    const streak = row.consecutive_noop_runs;
    const backoffThreshold = this.deps.noopBackoffStreak ?? 3;
    const storedFactor = Math.max(1, row.current_backoff_factor);
    const nextFactor = streak >= backoffThreshold ? storedFactor : 1;

    let nextRunAt: Date;
    if (row.cron_expr) {
      nextRunAt = nextCronRunAfter(row.cron_expr, timeZone, now);
      if (nextFactor > 1 && row.base_interval_sec) {
        // Backoff pushes the cron run later by whole base intervals.
        nextRunAt = new Date(nextRunAt.getTime() + row.base_interval_sec * 1000 * (nextFactor - 1));
      }
    } else if (row.base_interval_sec) {
      nextRunAt = new Date(now.getTime() + Math.max(1, row.base_interval_sec) * 1000 * nextFactor);
    } else {
      // No cron and no interval: retire rather than spin.
      await client.query(
        `UPDATE agent_schedules SET enabled = FALSE WHERE schedule_id = $1`,
        [row.schedule_id],
      );
      return;
    }

    // The noop streak is owned by the event consumer, which is the only place
    // that knows whether a wake produced anything. Clearing it here is what kept
    // the backoff factor pinned at 1; this statement must not touch it.
    await client.query(
      `UPDATE agent_schedules
          SET next_run_at = $2
        WHERE schedule_id = $1`,
      [row.schedule_id, nextRunAt],
    );
  }
}
