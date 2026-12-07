import crypto from 'node:crypto';
import { getZonedDateParts, wallClockToUtcCandidates } from '@ai-town/kernel-core';
import type { Pool } from 'pg';

export type ConciergeCalendarType = 'SOLAR' | 'LUNAR';
export type ConciergeRecurrenceRule = 'ONCE' | 'YEARLY' | 'MONTHLY';

export interface UpsertLifeConciergeInput {
  readonly category: string;
  readonly dedupFingerprint?: string;
  readonly title: string;
  readonly calendarType?: ConciergeCalendarType;
  readonly recurrenceRule?: ConciergeRecurrenceRule;
  readonly solarDate?: string; // YYYY-MM-DD when calendarType='SOLAR'
  readonly remindHour?: number;
  readonly remindMinute?: number;
  readonly lunarMonth?: number;
  readonly lunarDay?: number;
  readonly isLeapMonth?: boolean;
  readonly advanceRemindDays?: readonly number[];
  readonly autoErrandPolicy?: 'REMIND_ONLY' | 'ASK_TO_ACT' | 'AUTO_DELEGATE';
  readonly linkedTaskId?: string | null;
  readonly status?: string;
  readonly notes?: Record<string, unknown>;
  readonly now?: Date;
}

export interface LifeConciergeItemRecord {
  readonly itemId: string;
  readonly category: string;
  readonly dedupFingerprint: string | null;
  readonly title: string;
  readonly calendarType: ConciergeCalendarType;
  readonly recurrenceRule: ConciergeRecurrenceRule;
  readonly lunarMonth: number | null;
  readonly lunarDay: number | null;
  readonly isLeapMonth: boolean;
  readonly nextDueAt: Date | null;
  readonly advanceRemindDays: readonly number[];
  readonly autoErrandPolicy: string;
  readonly linkedTaskId: string | null;
  readonly status: string;
  readonly notes: Record<string, unknown>;
  readonly createdAt: Date;
  readonly updatedAt: Date;
}

/**
 * Astronomical Chinese Lunar table (1900..2100).
 * Bits: 0..3 = leap month (0 if none), 4..15 = months 1..12 (1=30d, 0=29d), 16 = leap month days (1=30d, 0=29d).
 */
const LUNAR_INFO: readonly number[] = [
  0x04bd8, 0x04ae0, 0x0a570, 0x054d5, 0x0d260, 0x0d950, 0x16554, 0x056a0, 0x09ad0, 0x055d2,
  0x04ae0, 0x0a5b6, 0x0a4d0, 0x0d250, 0x1d255, 0x0b540, 0x0d6a0, 0x0ada2, 0x095b0, 0x14977,
  0x04970, 0x0a4b0, 0x0b4b5, 0x06a50, 0x06d40, 0x1ab54, 0x02b60, 0x09570, 0x052f2, 0x04970,
  0x06566, 0x0d4a0, 0x0ea50, 0x06e95, 0x05ad0, 0x02b60, 0x186e3, 0x092e0, 0x1c8d7, 0x0c950,
  0x0d4a0, 0x1d8a6, 0x0b550, 0x056a0, 0x1a5b4, 0x025d0, 0x092d0, 0x0d2b2, 0x0a950, 0x0b557,
  0x06ca0, 0x0b550, 0x15355, 0x04da0, 0x0a5b0, 0x14573, 0x052b0, 0x0a9a8, 0x0e950, 0x06aa0,
  0x0aea6, 0x0ab50, 0x04b60, 0x0aae4, 0x0a570, 0x05260, 0x0f263, 0x0d950, 0x05b57, 0x056a0,
  0x096d0, 0x04dd5, 0x04ad0, 0x0a4d0, 0x0d4d4, 0x0d250, 0x0d558, 0x0b540, 0x0b6a0, 0x195a6,
  0x095b0, 0x049b0, 0x0a974, 0x0a4b0, 0x0b27a, 0x06a50, 0x06d40, 0x0af46, 0x0ab60, 0x09570,
  0x04af5, 0x04970, 0x064b0, 0x074a3, 0x0ea50, 0x06b58, 0x055c0, 0x0ab60, 0x096d5, 0x092e0,
  0x0c960, 0x0d954, 0x0d4a0, 0x0da50, 0x07552, 0x056a0, 0x0abb7, 0x025d0, 0x092d0, 0x0cab5,
  0x0a950, 0x0b4a0, 0x0baa4, 0x0ad50, 0x055d9, 0x04ba0, 0x0a5b0, 0x15176, 0x052b0, 0x0a930,
  0x07954, 0x06aa0, 0x0ad50, 0x05b52, 0x04b60, 0x0a6e6, 0x0a4e0, 0x0d260, 0x0ea65, 0x0d530,
  0x05aa0, 0x076a3, 0x096d0, 0x04afb, 0x04ad0, 0x0a4d0, 0x1d0b6, 0x0d250, 0x0d520, 0x0dd45,
  0x0b5a0, 0x056d0, 0x055b2, 0x049b0, 0x0a577, 0x0a4b0, 0x0aa50, 0x1b255, 0x06d20, 0x0ada0,
  0x14b63, 0x09370, 0x049f8, 0x04970, 0x064b0, 0x168a6, 0x0ea50, 0x06b20, 0x1a6c4, 0x0aae0,
  0x0a2e0, 0x0d2e3, 0x0c960, 0x0d557, 0x0d4a0, 0x0da50, 0x05d55, 0x056a0, 0x0a6d0, 0x055d4,
  0x052d0, 0x0a9b8, 0x0a950, 0x0b4a0, 0x0b6a6, 0x0ad50, 0x055a0, 0x0aba4, 0x0a5b0, 0x052b0,
  0x0b273, 0x06930, 0x07337, 0x06aa0, 0x0ad50, 0x14b55, 0x04b60, 0x0a570, 0x054e4, 0x0d160,
  0x0e968, 0x0d520, 0x0daa0, 0x16aa6, 0x056d0, 0x04ae0, 0x0a9d4, 0x0a2d0, 0x0d150, 0x0f252,
  0x0d520,
];

const LUNAR_BASE_UTC_MS = Date.UTC(1900, 0, 31);
const MS_PER_DAY = 86_400_000;

function getLeapMonth(year: number): number {
  const info = LUNAR_INFO[year - 1900] ?? 0;
  return info & 0xf;
}

function getLeapMonthDays(year: number): number {
  if (getLeapMonth(year) === 0) return 0;
  const info = LUNAR_INFO[year - 1900] ?? 0;
  return (info & 0x10000) !== 0 ? 30 : 29;
}

function getLunarMonthDays(year: number, month: number): number {
  const info = LUNAR_INFO[year - 1900] ?? 0;
  return (info & (0x10000 >> month)) !== 0 ? 30 : 29;
}

function getLunarYearDays(year: number): number {
  let sum = 348;
  const info = LUNAR_INFO[year - 1900] ?? 0;
  for (let i = 0x8000; i > 0x8; i >>= 1) {
    sum += (info & i) !== 0 ? 1 : 0;
  }
  return sum + getLeapMonthDays(year);
}

/**
 * Convert a Chinese lunar date (1900..2100) into Gregorian `{ year, month, day }`.
 */
export function lunarToSolarDate(
  lunarYear: number,
  lunarMonth: number,
  lunarDay: number,
  isLeapMonth = false,
): { year: number; month: number; day: number } {
  if (lunarYear < 1900 || lunarYear > 2100) {
    throw new RangeError(`Lunar year out of supported range 1900..2100: ${lunarYear}`);
  }
  if (lunarMonth < 1 || lunarMonth > 12 || lunarDay < 1 || lunarDay > 30) {
    throw new RangeError(`Invalid lunar month/day: ${lunarMonth}/${lunarDay}`);
  }

  let offsetDays = 0;
  for (let y = 1900; y < lunarYear; y++) {
    offsetDays += getLunarYearDays(y);
  }

  const leapMonth = getLeapMonth(lunarYear);
  for (let m = 1; m < lunarMonth; m++) {
    offsetDays += getLunarMonthDays(lunarYear, m);
    if (leapMonth > 0 && m === leapMonth) {
      offsetDays += getLeapMonthDays(lunarYear);
    }
  }

  if (isLeapMonth && leapMonth === lunarMonth) {
    offsetDays += getLunarMonthDays(lunarYear, lunarMonth);
  }

  const monthMaxDays =
    isLeapMonth && leapMonth === lunarMonth
      ? getLeapMonthDays(lunarYear)
      : getLunarMonthDays(lunarYear, lunarMonth);
  const clampedDay = Math.min(lunarDay, monthMaxDays);
  offsetDays += clampedDay - 1;

  const utcDate = new Date(LUNAR_BASE_UTC_MS + offsetDays * MS_PER_DAY);
  return {
    year: utcDate.getUTCFullYear(),
    month: utcDate.getUTCMonth() + 1,
    day: utcDate.getUTCDate(),
  };
}

function zonedWallClockToUtc(
  year: number,
  month: number,
  day: number,
  hour: number,
  minute: number,
  ownerTimezone: string,
): Date {
  const candidates = wallClockToUtcCandidates(year, month, day, hour, minute, ownerTimezone);
  if (candidates.length > 0) {
    return candidates[0]!;
  }
  const nextMin = wallClockToUtcCandidates(year, month, day, Math.min(23, hour + 1), 0, ownerTimezone);
  return nextMin[0] ?? new Date(Date.UTC(year, month - 1, day, hour, minute));
}

export function computeNextDueAt(
  input: Pick<
    UpsertLifeConciergeInput,
    'calendarType' | 'recurrenceRule' | 'solarDate' | 'lunarMonth' | 'lunarDay' | 'isLeapMonth' | 'remindHour' | 'remindMinute' | 'now'
  >,
  ownerTimezone: string,
): Date {
  const now = input.now ?? new Date();
  const hour = input.remindHour ?? 9;
  const minute = input.remindMinute ?? 0;
  const calendarType = input.calendarType ?? 'SOLAR';
  const recurrence = input.recurrenceRule ?? 'ONCE';
  const zonedNow = getZonedDateParts(now, ownerTimezone);

  if (calendarType === 'LUNAR') {
    const lMonth = input.lunarMonth ?? zonedNow.month;
    const lDay = input.lunarDay ?? zonedNow.day;
    const leap = input.isLeapMonth ?? false;

    for (let y = zonedNow.year - 1; y <= Math.min(2100, zonedNow.year + 5); y++) {
      if (y < 1900) continue;
      const effectiveLeap = leap && getLeapMonth(y) === lMonth;
      const solar = lunarToSolarDate(y, lMonth, lDay, effectiveLeap);
      const due = zonedWallClockToUtc(solar.year, solar.month, solar.day, hour, minute, ownerTimezone);
      if (due.getTime() > now.getTime() || recurrence === 'ONCE') {
        if (due.getTime() > now.getTime()) return due;
      }
    }
    const fallback = lunarToSolarDate(Math.min(2100, zonedNow.year + 1), lMonth, lDay, false);
    return zonedWallClockToUtc(fallback.year, fallback.month, fallback.day, hour, minute, ownerTimezone);
  }

  let baseYear = zonedNow.year;
  let baseMonth = zonedNow.month;
  let baseDay = zonedNow.day;
  if (input.solarDate) {
    const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(input.solarDate.trim());
    if (match) {
      baseYear = Number(match[1]);
      baseMonth = Number(match[2]);
      baseDay = Number(match[3]);
    }
  }

  let candidate = zonedWallClockToUtc(baseYear, baseMonth, baseDay, hour, minute, ownerTimezone);
  if (recurrence === 'ONCE' || candidate.getTime() > now.getTime()) {
    return candidate;
  }

  if (recurrence === 'MONTHLY') {
    for (let i = 1; i <= 24; i++) {
      const mTotal = baseMonth - 1 + i;
      const y = baseYear + Math.floor(mTotal / 12);
      const m = (mTotal % 12) + 1;
      const maxD = new Date(Date.UTC(y, m, 0)).getUTCDate();
      candidate = zonedWallClockToUtc(y, m, Math.min(baseDay, maxD), hour, minute, ownerTimezone);
      if (candidate.getTime() > now.getTime()) return candidate;
    }
  }

  for (let y = Math.max(baseYear + 1, zonedNow.year); y <= zonedNow.year + 5; y++) {
    const maxD = new Date(Date.UTC(y, baseMonth, 0)).getUTCDate();
    candidate = zonedWallClockToUtc(y, baseMonth, Math.min(baseDay, maxD), hour, minute, ownerTimezone);
    if (candidate.getTime() > now.getTime()) return candidate;
  }

  return candidate;
}

function buildDedupFingerprint(input: UpsertLifeConciergeInput): string {
  if (input.dedupFingerprint && input.dedupFingerprint.trim().length > 0) {
    return input.dedupFingerprint.trim();
  }
  const canonical = JSON.stringify({
    category: input.category,
    title: input.title.trim().toLowerCase(),
    calendarType: input.calendarType ?? 'SOLAR',
    lunarMonth: input.lunarMonth ?? null,
    lunarDay: input.lunarDay ?? null,
    solarDate: input.solarDate ?? null,
  });
  return `conc_${crypto.createHash('sha256').update(canonical).digest('hex').slice(0, 24)}`;
}

function mapConciergeRow(row: Record<string, unknown>): LifeConciergeItemRecord {
  return {
    itemId: String(row['item_id']),
    category: String(row['category']),
    dedupFingerprint: row['dedup_fingerprint'] ? String(row['dedup_fingerprint']) : null,
    title: String(row['title']),
    calendarType: String(row['calendar_type']) as ConciergeCalendarType,
    recurrenceRule: String(row['recurrence_rule']) as ConciergeRecurrenceRule,
    lunarMonth: row['lunar_month'] !== null ? Number(row['lunar_month']) : null,
    lunarDay: row['lunar_day'] !== null ? Number(row['lunar_day']) : null,
    isLeapMonth: Boolean(row['is_leap_month']),
    nextDueAt: row['next_due_at'] ? new Date(String(row['next_due_at'])) : null,
    advanceRemindDays: ((row['advance_remind_days'] as number[] | null) ?? [7, 3, 0]).map(Number),
    autoErrandPolicy: String(row['auto_errand_policy']),
    linkedTaskId: row['linked_task_id'] ? String(row['linked_task_id']) : null,
    status: String(row['status']),
    notes: (row['notes_json'] as Record<string, unknown>) ?? {},
    createdAt: new Date(String(row['created_at'])),
    updatedAt: new Date(String(row['updated_at'])),
  };
}

/**
 * Idempotently upsert a Solar or Lunar owner life concierge item with timezone-anchored `next_due_at`.
 */
export async function upsertLifeConciergeItem(
  pool: Pool,
  ownerTimezone: string,
  input: UpsertLifeConciergeInput,
): Promise<LifeConciergeItemRecord> {
  const calendarType: ConciergeCalendarType = input.calendarType ?? 'SOLAR';
  const recurrenceRule: ConciergeRecurrenceRule = input.recurrenceRule ?? 'ONCE';
  const fingerprint = buildDedupFingerprint(input);
  const nextDueAt = computeNextDueAt(input, ownerTimezone);

  const res = await pool.query<Record<string, unknown>>(
    `INSERT INTO life_concierge_items
       (category, dedup_fingerprint, title, calendar_type, recurrence_rule,
        lunar_month, lunar_day, is_leap_month, next_due_at,
        advance_remind_days, auto_errand_policy, linked_task_id, status, notes_json)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10::int[], $11, $12, $13, $14::jsonb)
     ON CONFLICT (dedup_fingerprint) DO UPDATE
     SET category = EXCLUDED.category,
         title = EXCLUDED.title,
         calendar_type = EXCLUDED.calendar_type,
         recurrence_rule = EXCLUDED.recurrence_rule,
         lunar_month = EXCLUDED.lunar_month,
         lunar_day = EXCLUDED.lunar_day,
         is_leap_month = EXCLUDED.is_leap_month,
         next_due_at = EXCLUDED.next_due_at,
         advance_remind_days = EXCLUDED.advance_remind_days,
         auto_errand_policy = EXCLUDED.auto_errand_policy,
         linked_task_id = COALESCE(EXCLUDED.linked_task_id, life_concierge_items.linked_task_id),
         status = EXCLUDED.status,
         notes_json = EXCLUDED.notes_json,
         updated_at = NOW()
     RETURNING *`,
    [
      input.category,
      fingerprint,
      input.title,
      calendarType,
      recurrenceRule,
      calendarType === 'LUNAR' ? (input.lunarMonth ?? null) : null,
      calendarType === 'LUNAR' ? (input.lunarDay ?? null) : null,
      calendarType === 'LUNAR' ? (input.isLeapMonth ?? false) : false,
      nextDueAt,
      [...(input.advanceRemindDays ?? [7, 3, 0])],
      input.autoErrandPolicy ?? 'REMIND_ONLY',
      input.linkedTaskId ?? null,
      input.status ?? 'UPCOMING',
      JSON.stringify(input.notes ?? {}),
    ],
  );

  return mapConciergeRow(res.rows[0]!);
}
