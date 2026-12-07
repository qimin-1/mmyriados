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
  paused_by_zone: boolean;
  enabled: boolean;
  next_run_at: Date | string;
  last_run_at: Date | string | null;
  created_at: Date | string;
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
    pausedByZone: Boolean(row.paused_by_zone),
    enabled: Boolean(row.enabled),
    nextRunAt: toDate(row.next_run_at),
    lastRunAt: row.last_run_at ? toDate(row.last_run_at) : null,
    createdAt: toDate(row.created_at),
  };
}

/**
 * Unified-timezone Autonomous Chrono Engine managing baseline daily pulses,
 * manager schedules with hard guardrails, 3-streak noop backoff, and zone pause interlock.
 */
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
         max_runs, per_run_token_budget, next_run_at
       ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)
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
        createdOrExisting.push(mapScheduleRow(existing.rows[0]));
        continue;
      }

      const nominalNext = nextCronRunAfter(cronExpr, timeZone, now);
      const jitterOffsetMin =
        jitterMinutes > 0 ? Math.round((Math.random() * 2 - 1) * jitterMinutes) : 0;
      const candidateNext = new Date(nominalNext.getTime() + jitterOffsetMin * 60_000);
      const nextRunAt =
        candidateNext.getTime() > now.getTime() ? candidateNext : nominalNext;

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

  async recordRunOutcome(
    client: PgQueryable,
    scheduleId: string,
    isProductive: boolean,
    timeZone: string = DEFAULT_OWNER_TIMEZONE,
    now: Date = new Date(),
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
        nextRunAt = baseNext;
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
