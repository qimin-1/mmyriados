import {
  cfg,
  onRuntimeConfigChange,
} from '@ai-town/shared-types';
import {
  estimateMinCronIntervalMinutes,
  getZonedDateParts,
  wallClockToUtcCandidates,
} from './cron.js';

export let DEFAULT_OWNER_TIMEZONE = cfg('global.owner_timezone');
export let DEFAULT_DAILY_BASELINE_TIMES = cfg('pulse.daily_baseline_times');
export let AI_MIN_CRON_MINUTES = cfg('schedule.ai_min_cron_minutes');
export let AI_MIN_DELAY_MINUTES = cfg('schedule.ai_min_delay_minutes');
export let MAX_TIMERS_PER_ZONE = cfg('schedule.max_timers_per_zone');
export let NOOP_BACKOFF_STREAK = cfg('schedule.noop_backoff_streak');
export const DEFAULT_PULSE_JITTER_MINUTES = 10;

export type ScheduleKind = 'SYSTEM_LIFE_PULSE' | 'AI_SELF_TIMER' | 'USER_CUSTOM';
export type TriggerMode = 'DELAY_ONCE' | 'CRON_REPEAT';

export class ChronoGuardrailError extends Error {
  constructor(
    public readonly code:
      | 'CRON_INTERVAL_TOO_SHORT'
      | 'DELAY_TOO_SHORT'
      | 'ZONE_TIMER_CAP_EXCEEDED'
      | 'INVALID_SCHEDULE_INPUT',
    message: string,
  ) {
    super(message);
    this.name = 'ChronoGuardrailError';
  }
}

export interface CreateScheduleInput {
  readonly scheduleKind?: ScheduleKind;
  readonly creatorAgentId?: string | null;
  readonly targetAgentId: string;
  readonly zoneId: string;
  readonly triggerMode: TriggerMode;
  readonly cronExpr?: string | null;
  readonly delayMinutes?: number;
  readonly baseIntervalSec?: number | null;
  readonly wakeReason: string;
  readonly maxRuns?: number | null;
  readonly perRunTokenBudget?: number;
  readonly misfire?: string;
  readonly timeZone?: string;
  readonly now?: Date;
}

export interface AgentScheduleRecord {
  readonly scheduleId: string;
  readonly scheduleKind: ScheduleKind;
  readonly creatorAgentId: string | null;
  readonly targetAgentId: string;
  readonly zoneId: string;
  readonly triggerMode: TriggerMode;
  readonly cronExpr: string | null;
  readonly baseIntervalSec: number | null;
  readonly currentBackoffFactor: number;
  readonly consecutiveNoopRuns: number;
  readonly wakeReason: string;
  readonly maxRuns: number | null;
  readonly runsCompleted: number;
  readonly perRunTokenBudget: number;
  readonly misfire?: string;
  readonly pausedByZone: boolean;
  readonly enabled: boolean;
  readonly nextRunAt: Date;
  readonly lastRunAt: Date | null;
  readonly createdAt: Date;
  readonly version?: number;
}

export interface BackoffState {
  readonly consecutiveNoopRuns: number;
  readonly currentBackoffFactor: number;
}

export interface BaselinePulseSlot {
  readonly baselineLabel: string;
  readonly nominalAt: Date;
  readonly jitteredAt: Date;
  readonly jitterMinutes: number;
}

/**
 * Pure guardrail validator for manager-created schedules (`AI_SELF_TIMER`).
 * Enforces: cron >= 30 min, delay >= 5 min, and <= 10 active timers per zone.
 */
export function assertScheduleGuardrails(
  input: Pick<
    CreateScheduleInput,
    'scheduleKind' | 'triggerMode' | 'cronExpr' | 'delayMinutes' | 'baseIntervalSec' | 'now'
  >,
  existingZoneTimersCount: number,
  timeZone: string = DEFAULT_OWNER_TIMEZONE,
): void {
  const kind = input.scheduleKind ?? 'AI_SELF_TIMER';
  if (kind !== 'AI_SELF_TIMER') {
    return;
  }

  if (existingZoneTimersCount >= MAX_TIMERS_PER_ZONE) {
    throw new ChronoGuardrailError(
      'ZONE_TIMER_CAP_EXCEEDED',
      `Zone already has ${existingZoneTimersCount} active AI timers (cap is ${MAX_TIMERS_PER_ZONE})`,
    );
  }

  if (input.triggerMode === 'DELAY_ONCE') {
    const delayMin = input.delayMinutes ?? 0;
    if (!Number.isFinite(delayMin) || delayMin < AI_MIN_DELAY_MINUTES) {
      throw new ChronoGuardrailError(
        'DELAY_TOO_SHORT',
        `AI delay schedule must be at least ${AI_MIN_DELAY_MINUTES} minutes, got ${delayMin}`,
      );
    }
    return;
  }

  if (!input.cronExpr || input.cronExpr.trim().length === 0) {
    throw new ChronoGuardrailError(
      'INVALID_SCHEDULE_INPUT',
      'CRON_REPEAT schedule requires a non-empty cronExpr',
    );
  }

  const minCronMin = estimateMinCronIntervalMinutes(
    input.cronExpr,
    timeZone,
    input.now ?? new Date(),
  );
  if (minCronMin < AI_MIN_CRON_MINUTES) {
    throw new ChronoGuardrailError(
      'CRON_INTERVAL_TOO_SHORT',
      `AI cron interval (${minCronMin}m) is below minimum ${AI_MIN_CRON_MINUTES}m`,
    );
  }

  if (
    input.baseIntervalSec !== undefined &&
    input.baseIntervalSec !== null &&
    input.baseIntervalSec < AI_MIN_CRON_MINUTES * 60
  ) {
    throw new ChronoGuardrailError(
      'CRON_INTERVAL_TOO_SHORT',
      `AI baseIntervalSec (${input.baseIntervalSec}s) is below minimum ${AI_MIN_CRON_MINUTES * 60}s`,
    );
  }
}

/**
 * Pure 3-streak noop backoff calculator:
 * - Productive run resets `consecutiveNoopRuns = 0` and `currentBackoffFactor = 1`.
 * - Every `streakThreshold` (default 3) consecutive noop runs doubles `currentBackoffFactor` (`1 -> 2 -> 4 -> ...`).
 */
export function computeBackoffUpdate(
  consecutiveNoopRuns: number,
  currentBackoffFactor: number,
  isProductive: boolean,
  streakThreshold: number = NOOP_BACKOFF_STREAK,
): BackoffState {
  if (isProductive) {
    return {
      consecutiveNoopRuns: 0,
      currentBackoffFactor: 1,
    };
  }

  const nextNoopRuns = consecutiveNoopRuns + 1;
  const shouldDouble = nextNoopRuns >= streakThreshold && nextNoopRuns % streakThreshold === 0;
  return {
    consecutiveNoopRuns: nextNoopRuns,
    currentBackoffFactor: shouldDouble ? currentBackoffFactor * 2 : currentBackoffFactor,
  };
}

/**
 * Compute daily baseline pulse instants (`09:00`, `14:30`, `21:00`) for the calendar date of
 * `referenceDate` in `timeZone`, applying symmetric `[-jitterMinutes, +jitterMinutes]` offset.
 */
export function computeDailyBaselinePulseSlots(
  referenceDate: Date,
  timeZone: string = DEFAULT_OWNER_TIMEZONE,
  baselineTimes: readonly string[] = DEFAULT_DAILY_BASELINE_TIMES,
  jitterMinutes: number = DEFAULT_PULSE_JITTER_MINUTES,
  randomFn: () => number = Math.random,
): BaselinePulseSlot[] {
  const zoned = getZonedDateParts(referenceDate, timeZone);
  const slots: BaselinePulseSlot[] = [];

  for (const hhmm of baselineTimes) {
    const match = /^(\d{2}):(\d{2})$/.exec(hhmm.trim());
    if (!match) {
      throw new Error(`Invalid baseline pulse time "${hhmm}", expected HH:MM`);
    }
    const hour = Number(match[1]);
    const minute = Number(match[2]);
    const candidates = wallClockToUtcCandidates(
      zoned.year,
      zoned.month,
      zoned.day,
      hour,
      minute,
      timeZone,
    );
    const nominalAt = candidates[0];
    if (!nominalAt) {
      continue;
    }
    const jitterOffsetMin =
      jitterMinutes > 0 ? Math.round((randomFn() * 2 - 1) * jitterMinutes) : 0;
    const jitteredAt = new Date(nominalAt.getTime() + jitterOffsetMin * 60_000);
    slots.push({
      baselineLabel: hhmm,
      nominalAt,
      jitteredAt,
      jitterMinutes: jitterOffsetMin,
    });
  }

  return slots.sort((a, b) => a.jitteredAt.getTime() - b.jitteredAt.getTime());
}

/**
 * Find the next baseline pulse instant strictly after `afterDate` in `timeZone`.
 */
export function nextDailyBaselinePulseAfter(
  afterDate: Date,
  timeZone: string = DEFAULT_OWNER_TIMEZONE,
  baselineTimes: readonly string[] = DEFAULT_DAILY_BASELINE_TIMES,
  jitterMinutes: number = DEFAULT_PULSE_JITTER_MINUTES,
  randomFn: () => number = Math.random,
): BaselinePulseSlot {
  const todaySlots = computeDailyBaselinePulseSlots(
    afterDate,
    timeZone,
    baselineTimes,
    jitterMinutes,
    randomFn,
  );
  const nextToday = todaySlots.find((s) => s.jitteredAt.getTime() > afterDate.getTime());
  if (nextToday) {
    return nextToday;
  }

  const tomorrow = new Date(afterDate.getTime() + 86_400_000);
  const tomorrowSlots = computeDailyBaselinePulseSlots(
    tomorrow,
    timeZone,
    baselineTimes,
    jitterMinutes,
    randomFn,
  );
  if (tomorrowSlots.length === 0) {
    throw new Error(`Unable to compute next baseline pulse in timezone "${timeZone}"`);
  }
  return tomorrowSlots[0]!;
}

/**
 * Keeps the exported values in step with `system_configs`.
 *
 * They are captured at import time because callers use them as values,
 * so a snapshot published later has to write them again.
 */
function refreshFromRuntimeConfig(): void {
  DEFAULT_OWNER_TIMEZONE = cfg('global.owner_timezone');
  DEFAULT_DAILY_BASELINE_TIMES = cfg('pulse.daily_baseline_times');
  AI_MIN_CRON_MINUTES = cfg('schedule.ai_min_cron_minutes');
  AI_MIN_DELAY_MINUTES = cfg('schedule.ai_min_delay_minutes');
  MAX_TIMERS_PER_ZONE = cfg('schedule.max_timers_per_zone');
  NOOP_BACKOFF_STREAK = cfg('schedule.noop_backoff_streak');
}
onRuntimeConfigChange(refreshFromRuntimeConfig);
