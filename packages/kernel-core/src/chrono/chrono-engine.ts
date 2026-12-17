import type { PgQueryable } from '../fsm/state-machine.js';
import { nextCronRunAfter } from './cron.js';
import {
  AI_MIN_DELAY_MINUTES,
  assertScheduleGuardrails,
  computeBackoffUpdate,
  DEFAULT_DAILY_BASELINE_TIMES,
  DEFAULT_OWNER_TIMEZONE,
  DEFAULT_PULSE_JITTER_MINUTES,
  type AgentScheduleRecord,
  type CreateScheduleInput,
  type ScheduleKind,
  type TriggerMode,
} from './guardrails.js';

interface ScheduleRow {
  schedule_id: string;
  schedule_kind: ScheduleKind;
  creator_agent_id: string | null;
  target_agent_id: string;
  zone_id: string;
  trigger_mode: TriggerMode;
  cron_expr: string | null;
  base_interval_sec: number | null;
  current_backoff_factor: number;
  consecutive_noop_runs: number;
  wake_reason: string;
  max_runs: number | null;
  runs_completed: number;
  per_run_token_budget: string | number;
  misfire?: string;
  paused_by_zone: boolean;
  enabled: boolean;
  next_run_at: Date | string;
  last_run_at: Date | string | null;
  created_at: Date | string;
  version?: number | string;
}

function toDate(val: Date | string): Date {
  return val instanceof Date ? val : new Date(val);
}

function mapScheduleRow(row: ScheduleRow): AgentScheduleRecord {
  return {
    scheduleId: row.schedule_id,
    scheduleKind: row.schedule_kind,
    creatorAgentId: row.creator_agent_id,
    targetAgentId: row.target_agent_id,
    zoneId: row.zone_id,
    triggerMode: row.trigger_mode,
    cronExpr: row.cron_expr,
    baseIntervalSec: row.base_interval_sec !== null ? Number(row.base_interval_sec) : null,
    currentBackoffFactor: Number(row.current_backoff_factor),
    consecutiveNoopRuns: Number(row.consecutive_noop_runs),
    wakeReason: row.wake_reason,
    maxRuns: row.max_runs !== null ? Number(row.max_runs) : null,
    runsCompleted: Number(row.runs_completed),
    perRunTokenBudget: Number(row.per_run_token_budget),
    misfire: row.misfire ?? 'RUN_LATEST',
    pausedByZone: Boolean(row.paused_by_zone),
    enabled: Boolean(row.enabled),
    nextRunAt: toDate(row.next_run_at),
    lastRunAt: row.last_run_at ? toDate(row.last_run_at) : null,
    createdAt: toDate(row.created_at),
    version: row.version != null ? Number(row.version) : 1,
  };
}

/**
 * Unified-timezone Autonomous Chrono Engine managing baseline daily pulses,
 * manager schedules with hard guardrails, 3-streak noop backoff, and zone pause interlock.
 */
/**
 * The nominal cron time, offset by a random ±`jitterMinutes`.
 *
 * Two properties matter and both are easy to get wrong:
 *
 *   * the offset is per row, not per agent — three pulses on one agent should not
 *     fire together;
 *   * the result is never allowed to land in the past, so a small jitter cannot
 *     make an already-due row skip its window.
 *
 * Used on insert AND on advance. Applying it only on insert was the bug: the first
 * run of each row advanced it straight back onto the exact hour.
 */
function jitteredNextRun(nominal: Date, now: Date, jitterMinutes: number): Date {
  if (jitterMinutes <= 0) return nominal;
  /*
   * A zero offset is rejected rather than accepted.
   *
   * Rounding a uniform draw over the +/-jitter window returns zero roughly one time
   * in (2 * jitter + 1), and a row that lands on zero is indistinguishable from one
   * that was never staggered. Measured live: two rows still sat exactly on 14:30
   * after the first pass for that reason. One redraw with a non-zero magnitude fixes
   * it while keeping the spread symmetric, because the sign is still random.
   */
  let offsetMin = Math.round((Math.random() * 2 - 1) * jitterMinutes);
  if (offsetMin === 0) {
    const magnitude = 1 + Math.floor(Math.random() * jitterMinutes);
    offsetMin = Math.random() < 0.5 ? -magnitude : magnitude;
  }
  const candidate = new Date(nominal.getTime() + offsetMin * 60_000);
  return candidate.getTime() > now.getTime() ? candidate : nominal;
}

export class AutonomousChronoEngine {
  async createSchedule(
    client: PgQueryable,
    input: CreateScheduleInput,
  ): Promise<AgentScheduleRecord> {
    const scheduleKind = input.scheduleKind ?? 'AI_SELF_TIMER';
    const timeZone = input.timeZone ?? DEFAULT_OWNER_TIMEZONE;
    const now = input.now ?? new Date();

    const countRes = await client.query<{ cnt: number }>(
      `SELECT COUNT(*)::int AS cnt
       FROM agent_schedules
       WHERE zone_id = $1
         AND enabled = TRUE
         AND schedule_kind = 'AI_SELF_TIMER'`,
      [input.zoneId],
    );
    const activeCount = Number(countRes.rows[0]?.cnt ?? 0);

    assertScheduleGuardrails({ ...input, scheduleKind, now }, activeCount, timeZone);

    const nextRunAt =
      input.triggerMode === 'DELAY_ONCE'
        ? new Date(now.getTime() + (input.delayMinutes ?? AI_MIN_DELAY_MINUTES) * 60_000)
        : nextCronRunAfter(input.cronExpr!, timeZone, now);

    const res = await client.query<ScheduleRow>(
      `INSERT INTO agent_schedules (
         schedule_kind, creator_agent_id, target_agent_id, zone_id,
         trigger_mode, cron_expr, base_interval_sec, wake_reason,
         max_runs, per_run_token_budget, next_run_at, misfire
       ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)
       RETURNING *`,
      [
        scheduleKind,
        input.creatorAgentId ?? null,
        input.targetAgentId,
        input.zoneId,
        input.triggerMode,
        input.cronExpr ?? null,
        input.baseIntervalSec ?? null,
        input.wakeReason,
        input.maxRuns ?? null,
        input.perRunTokenBudget ?? 50_000,
        nextRunAt,
        input.misfire ?? 'RUN_LATEST',
      ],
    );

    return mapScheduleRow(res.rows[0]!);
  }

  async ensureBaselineLifePulses(
    client: PgQueryable,
    targetAgentId: string,
    zoneId: string,
    timeZone: string = DEFAULT_OWNER_TIMEZONE,
    baselineTimes: readonly string[] = DEFAULT_DAILY_BASELINE_TIMES,
    jitterMinutes: number = DEFAULT_PULSE_JITTER_MINUTES,
    now: Date = new Date(),
  ): Promise<AgentScheduleRecord[]> {
    const createdOrExisting: AgentScheduleRecord[] = [];

    for (const hhmm of baselineTimes) {
      const match = /^(\d{2}):(\d{2})$/.exec(hhmm.trim());
      if (!match) {
        throw new Error(`Invalid baseline pulse time "${hhmm}"`);
      }
      const cronExpr = `${Number(match[2])} ${Number(match[1])} * * *`;
      const existing = await client.query<ScheduleRow>(
        `SELECT * FROM agent_schedules
         WHERE schedule_kind = 'SYSTEM_LIFE_PULSE'
           AND target_agent_id = $1
           AND zone_id = $2
           AND cron_expr = $3
           AND enabled = TRUE
         LIMIT 1`,
        [targetAgentId, zoneId, cronExpr],
      );
      if (existing.rows[0]) {
        /*
         * An existing row is re-timed, not merely accepted.
         *
         * Jitter used to be applied on INSERT only, so rows seeded before the
         * feature existed kept their exact hour forever: measured live, nine
         * enabled SYSTEM_LIFE_PULSE rows all on 09:00:00 / 14:30:00 / 21:00:00.
         * Re-staggering only rows that sit exactly on the nominal minute keeps this
         * idempotent — a row already off the hour is left alone, so repeated boots
         * do not walk it further away from its baseline.
         */
        const staggered = await this.restaggerIfOnTheHour(
          client,
          existing.rows[0],
          cronExpr,
          timeZone,
          now,
          jitterMinutes,
        );
        createdOrExisting.push(mapScheduleRow(staggered));
        continue;
      }

      const nominalNext = nextCronRunAfter(cronExpr, timeZone, now);
      const nextRunAt = jitteredNextRun(nominalNext, now, jitterMinutes);

      const inserted = await client.query<ScheduleRow>(
        `INSERT INTO agent_schedules (
           schedule_kind, creator_agent_id, target_agent_id, zone_id,
           trigger_mode, cron_expr, wake_reason, per_run_token_budget, next_run_at
         ) VALUES ('SYSTEM_LIFE_PULSE', NULL, $1, $2, 'CRON_REPEAT', $3, $4, 50000, $5)
         RETURNING *`,
        [targetAgentId, zoneId, cronExpr, `Baseline daily life pulse (${hhmm} ${timeZone})`, nextRunAt],
      );
      createdOrExisting.push(mapScheduleRow(inserted.rows[0]!));
    }

    return createdOrExisting;
  }

  /**
   * Re-times one schedule row that still sits exactly on its cron minute.
   *
   * Called for rows that already exist when the baseline is re-seeded. A row that is
   * already off the hour is returned untouched, which is what makes this safe to run
   * on every boot: the stagger is applied once and then preserved.
   */
  private async restaggerIfOnTheHour(
    client: PgQueryable,
    row: ScheduleRow,
    cronExpr: string,
    timeZone: string,
    now: Date,
    jitterMinutes: number,
  ): Promise<ScheduleRow> {
    if (jitterMinutes <= 0) return row;
    const currentNext = toDate(row.next_run_at);
    const nominal = nextCronRunAfter(cronExpr, timeZone, now);
    /*
     * Compare against the minute THIS cron names, not against a whole hour.
     *
     * The first version tested `minutes % 60 === 0`, which only holds for a `0 H * * *`
     * expression — a `30 14 * * *` row sitting exactly on 14:30 was never recognised
     * as un-staggered and kept its exact time, which is what two rows were still doing
     * after the first pass. Matching the nominal minute works for any offset.
     */
    // Same wall-clock minute as the cron names. Compared in absolute time so the
    // server's own timezone cannot shift the answer.
    const sameMinute =
      Math.floor(currentNext.getTime() / 60_000) === Math.floor(nominal.getTime() / 60_000);
    if (!sameMinute) {
      // Already off its cron minute: staggered by an earlier pass or by the insert
      // path. Moving it again would walk it further from its baseline every boot.
      return row;
    }
    const staggered = jitteredNextRun(nominal, now, jitterMinutes);
    if (staggered.getTime() === currentNext.getTime()) return row;
    const updated = await client.query<ScheduleRow>(
      `UPDATE agent_schedules SET next_run_at = $2 WHERE schedule_id = $1 RETURNING *`,
      [row.schedule_id, staggered],
    );
    return updated.rows[0] ?? row;
  }

  async recordRunOutcome(
    client: PgQueryable,
    scheduleId: string,
    isProductive: boolean,
    timeZone: string = DEFAULT_OWNER_TIMEZONE,
    now: Date = new Date(),
    /** Pulse jitter in minutes; the factory value applies when omitted. */
    jitterMinutes: number = DEFAULT_PULSE_JITTER_MINUTES,
  ): Promise<AgentScheduleRecord> {
    const existingRes = await client.query<ScheduleRow>(
      `SELECT * FROM agent_schedules WHERE schedule_id = $1 FOR UPDATE`,
      [scheduleId],
    );
    const currentRow = existingRes.rows[0];
    if (!currentRow) {
      throw new Error(`Schedule not found: ${scheduleId}`);
    }
    const current = mapScheduleRow(currentRow);
    const nextBackoff = computeBackoffUpdate(
      current.consecutiveNoopRuns,
      current.currentBackoffFactor,
      isProductive,
    );

    const nextRunsCompleted = current.runsCompleted + 1;
    const hitMaxRuns = current.maxRuns !== null && nextRunsCompleted >= current.maxRuns;
    const stillEnabled = current.triggerMode === 'DELAY_ONCE' ? false : !hitMaxRuns && current.enabled;

    let nextRunAt = current.nextRunAt;
    if (stillEnabled && current.triggerMode === 'CRON_REPEAT' && current.cronExpr) {
      const baseNext = nextCronRunAfter(current.cronExpr, timeZone, now);
      if (nextBackoff.currentBackoffFactor <= 1) {
        /*
         * Jittered, not the nominal cron time. Without this every advance snapped
         * the row back onto the exact hour, undoing whatever stagger it was seeded
         * with — so the ±10m spread decayed to zero after the first run of each row.
         */
        nextRunAt = jitteredNextRun(baseNext, now, jitterMinutes);
      } else if (current.baseIntervalSec !== null) {
        nextRunAt = new Date(
          now.getTime() + current.baseIntervalSec * nextBackoff.currentBackoffFactor * 1000,
        );
      } else {
        const deltaMs = baseNext.getTime() - now.getTime();
        nextRunAt = new Date(now.getTime() + deltaMs * nextBackoff.currentBackoffFactor);
      }
    }

    const updated = await client.query<ScheduleRow>(
      `UPDATE agent_schedules
       SET runs_completed = $2,
           consecutive_noop_runs = $3,
           current_backoff_factor = $4,
           enabled = $5,
           last_run_at = $6,
           next_run_at = $7
       WHERE schedule_id = $1
       RETURNING *`,
      [
        scheduleId,
        nextRunsCompleted,
        nextBackoff.consecutiveNoopRuns,
        nextBackoff.currentBackoffFactor,
        stillEnabled,
        now,
        nextRunAt,
      ],
    );
    return mapScheduleRow(updated.rows[0]!);
  }

  async pauseZoneSchedules(client: PgQueryable, zoneId: string): Promise<number> {
    const res = await client.query<{ schedule_id: string }>(
      `UPDATE agent_schedules
       SET paused_by_zone = TRUE
       WHERE zone_id = $1 AND paused_by_zone = FALSE
       RETURNING schedule_id`,
      [zoneId],
    );
    return res.rowCount ?? 0;
  }

  async resumeZoneSchedules(
    client: PgQueryable,
    zoneId: string,
    timeZone: string = DEFAULT_OWNER_TIMEZONE,
    now: Date = new Date(),
  ): Promise<number> {
    const pausedRes = await client.query<ScheduleRow>(
      `SELECT * FROM agent_schedules
       WHERE zone_id = $1 AND paused_by_zone = TRUE
       FOR UPDATE`,
      [zoneId],
    );
    let count = 0;
    for (const row of pausedRes.rows) {
      const sched = mapScheduleRow(row);
      let nextRunAt = sched.nextRunAt;
      if (
        sched.enabled &&
        sched.triggerMode === 'CRON_REPEAT' &&
        sched.cronExpr &&
        sched.nextRunAt.getTime() <= now.getTime()
      ) {
        nextRunAt = nextCronRunAfter(sched.cronExpr, timeZone, now);
      }
      await client.query(
        `UPDATE agent_schedules
         SET paused_by_zone = FALSE, next_run_at = $2
         WHERE schedule_id = $1`,
        [sched.scheduleId, nextRunAt],
      );
      count += 1;
    }
    return count;
  }

  async cancelSchedule(client: PgQueryable, scheduleId: string): Promise<boolean> {
    const res = await client.query(
      `UPDATE agent_schedules SET enabled = FALSE WHERE schedule_id = $1`,
      [scheduleId],
    );
    return (res.rowCount ?? 0) > 0;
  }

  async listSchedules(
    client: PgQueryable,
    filter: { zoneId?: string; targetAgentId?: string; enabledOnly?: boolean } = {},
  ): Promise<AgentScheduleRecord[]> {
    const clauses: string[] = [];
    const params: unknown[] = [];

    if (filter.zoneId) {
      params.push(filter.zoneId);
      clauses.push(`zone_id = $${params.length}`);
    }
    if (filter.targetAgentId) {
      params.push(filter.targetAgentId);
      clauses.push(`target_agent_id = $${params.length}`);
    }
    if (filter.enabledOnly ?? true) {
      clauses.push('enabled = TRUE');
    }

    const whereSql = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
    const res = await client.query<ScheduleRow>(
      `SELECT * FROM agent_schedules ${whereSql} ORDER BY next_run_at ASC`,
      params,
    );
    return res.rows.map(mapScheduleRow);
  }

  async findDueSchedules(
    client: PgQueryable,
    now: Date = new Date(),
    limit: number = 20,
  ): Promise<AgentScheduleRecord[]> {
    const res = await client.query<ScheduleRow>(
      `SELECT * FROM agent_schedules
       WHERE enabled = TRUE
         AND paused_by_zone = FALSE
         AND next_run_at <= $1
       ORDER BY next_run_at ASC
       LIMIT $2`,
      [now, limit],
    );
    return res.rows.map(mapScheduleRow);
  }
}
