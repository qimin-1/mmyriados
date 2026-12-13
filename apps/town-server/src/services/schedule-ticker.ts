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
      try {
        await client.query('BEGIN');
        // SKIP LOCKED keeps concurrent ticks from double-firing a schedule.
        const due = await client.query<DueScheduleRow>(
          `SELECT schedule_id, schedule_kind, target_agent_id, zone_id,
                  trigger_mode, cron_expr, base_interval_sec,
                  current_backoff_factor, consecutive_noop_runs, runs_completed,
                  max_runs, wake_reason, per_run_token_budget
             FROM agent_schedules
            WHERE enabled = TRUE
              AND paused_by_zone = FALSE
              AND next_run_at <= NOW()
            ORDER BY next_run_at ASC
            LIMIT 50
              FOR UPDATE SKIP LOCKED`,
        );

        for (const row of due.rows) {
          // The wakeup itself is an event: one execution path, retries included.
          await client.query(
            `INSERT INTO event_queue
               (event_type, target_agent_id, coalesce_key, priority, payload_json)
             VALUES ('SCHEDULE_DUE', $1, $2, 60, $3::jsonb)`,
            [
              row.target_agent_id,
              `schedule:${row.schedule_id}`,
              JSON.stringify({
                scheduleId: row.schedule_id,
                scheduleKind: row.schedule_kind,
                zoneId: row.zone_id,
                wakeReason: row.wake_reason,
                perRunTokenBudget: Number(row.per_run_token_budget),
              }),
            ],
          );
          await client.query('SELECT pg_notify($1, $2)', [
            'town_events',
            JSON.stringify({ type: 'SCHEDULE_DUE', scheduleId: row.schedule_id }),
          ]);

          await this.advance(client, row);
          fired += 1;
        }

        await client.query('COMMIT');
      } catch (err) {
        await client.query('ROLLBACK').catch(() => undefined);
        throw err;
      } finally {
        client.release();
      }

      this.lastFired = fired;
      this.lastTickAt = new Date();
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

  /** Advance `next_run_at`, or retire the schedule when it is done. */
  private async advance(
    client: { query: (sql: string, params?: unknown[]) => Promise<unknown> },
    row: DueScheduleRow,
  ): Promise<void> {
    const runsCompleted = row.runs_completed + 1;
    const reachedMax = row.max_runs !== null && runsCompleted >= row.max_runs;

    if (row.trigger_mode === 'DELAY_ONCE' || reachedMax) {
      await client.query(
        `UPDATE agent_schedules
            SET enabled = FALSE,
                runs_completed = $2,
                last_run_at = NOW()
          WHERE schedule_id = $1`,
        [row.schedule_id, runsCompleted],
      );
      return;
    }

    const timeZone = this.deps.ownerTimezone ?? 'Asia/Shanghai';
    /*
     * The factor is READ here, not computed.
     *
     * It used to be doubled again from the column the consumer had already doubled,
     * and the two caps disagreed (16 here, 8 there), so the cadence collapsed faster
     * than the spec's 1,1,2,2,2,4 and the stored value oscillated. `schedule-wake` is
     * the single writer of `current_backoff_factor`; the ticker only applies it.
     */
    const streak = row.consecutive_noop_runs;
    const backoffThreshold = this.deps.noopBackoffStreak ?? 3;
    const storedFactor = Math.max(1, row.current_backoff_factor);
    const nextFactor = streak >= backoffThreshold ? storedFactor : 1;

    let nextRunAt: Date;
    if (row.cron_expr) {
      nextRunAt = nextCronRunAfter(row.cron_expr, timeZone, new Date());
      if (nextFactor > 1 && row.base_interval_sec) {
        // Backoff pushes the cron run later by whole base intervals.
        nextRunAt = new Date(nextRunAt.getTime() + row.base_interval_sec * 1000 * (nextFactor - 1));
      }
    } else if (row.base_interval_sec) {
      nextRunAt = new Date(Date.now() + row.base_interval_sec * 1000 * nextFactor);
    } else {
      // No cron and no interval: retire rather than spin.
      await client.query(
        `UPDATE agent_schedules SET enabled = FALSE, runs_completed = $2, last_run_at = NOW()
          WHERE schedule_id = $1`,
        [row.schedule_id, runsCompleted],
      );
      return;
    }

    // The noop streak is owned by the event consumer, which is the only place
    // that knows whether a wake produced anything. Clearing it here is what kept
    // the backoff factor pinned at 1; this statement must not touch it.
    await client.query(
      `UPDATE agent_schedules
          SET runs_completed = $2,
              next_run_at = $4,
              last_run_at = NOW()
        WHERE schedule_id = $1`,
      [row.schedule_id, runsCompleted, nextFactor, nextRunAt],
    );
  }
}
