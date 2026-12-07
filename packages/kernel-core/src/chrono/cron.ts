const MONTH_ALIASES: Readonly<Record<string, number>> = {
  jan: 1,
  feb: 2,
  mar: 3,
  apr: 4,
  may: 5,
  jun: 6,
  jul: 7,
  aug: 8,
  sep: 9,
  oct: 10,
  nov: 11,
  dec: 12,
};

const DOW_ALIASES: Readonly<Record<string, number>> = {
  sun: 0,
  mon: 1,
  tue: 2,
  wed: 3,
  thu: 4,
  fri: 5,
  sat: 6,
};

export interface ParsedCron {
  readonly expression: string;
  readonly minutes: readonly number[];
  readonly hours: readonly number[];
  readonly daysOfMonth: ReadonlySet<number>;
  readonly months: ReadonlySet<number>;
  readonly daysOfWeek: ReadonlySet<number>;
  readonly domWildcard: boolean;
  readonly dowWildcard: boolean;
}

export interface ZonedDateParts {
  readonly year: number;
  readonly month: number;
  readonly day: number;
  readonly hour: number;
  readonly minute: number;
  readonly second: number;
  readonly dayOfWeek: number;
}

const formatterCache = new Map<string, Intl.DateTimeFormat>();

function getFormatter(timeZone: string): Intl.DateTimeFormat {
  let fmt = formatterCache.get(timeZone);
  if (!fmt) {
    fmt = new Intl.DateTimeFormat('en-US', {
      timeZone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      weekday: 'short',
      hourCycle: 'h23',
    });
    formatterCache.set(timeZone, fmt);
  }
  return fmt;
}

/**
 * Extract wall-clock date/time parts for a UTC `Date` in an explicit IANA timezone.
 */
export function getZonedDateParts(date: Date, timeZone: string): ZonedDateParts {
  const parts = getFormatter(timeZone).formatToParts(date);
  let year = 0;
  let month = 0;
  let day = 0;
  let hour = 0;
  let minute = 0;
  let second = 0;
  let dayOfWeek = 0;

  for (const part of parts) {
    switch (part.type) {
      case 'year':
        year = Number(part.value);
        break;
      case 'month':
        month = Number(part.value);
        break;
      case 'day':
        day = Number(part.value);
        break;
      case 'hour':
        hour = Number(part.value) % 24;
        break;
      case 'minute':
        minute = Number(part.value);
        break;
      case 'second':
        second = Number(part.value);
        break;
      case 'weekday': {
        const mapped = DOW_ALIASES[part.value.toLowerCase()];
        if (mapped !== undefined) {
          dayOfWeek = mapped;
        }
        break;
      }
      default:
        break;
    }
  }

  return { year, month, day, hour, minute, second, dayOfWeek };
}

function parseTokenValue(
  raw: string,
  min: number,
  max: number,
  aliases?: Readonly<Record<string, number>>,
  mapSevenToZero = false,
): number {
  const lower = raw.trim().toLowerCase();
  let num: number;
  if (aliases && lower in aliases) {
    num = aliases[lower]!;
  } else {
    if (!/^\d+$/.test(lower)) {
      throw new Error(`Invalid cron token "${raw}"`);
    }
    num = Number(lower);
  }
  if (mapSevenToZero && num === 7) {
    num = 0;
  }
  if (!Number.isInteger(num) || num < min || num > max) {
    throw new Error(`Cron value "${raw}" out of range [${min}, ${max}]`);
  }
  return num;
}

function parseCronField(
  field: string,
  min: number,
  max: number,
  aliases?: Readonly<Record<string, number>>,
  mapSevenToZero = false,
): { values: number[]; isWildcard: boolean } {
  const trimmed = field.trim();
  if (trimmed.length === 0) {
    throw new Error('Empty cron field');
  }
  const isWildcard = trimmed === '*';
  const result = new Set<number>();

  for (const segment of trimmed.split(',')) {
    const slashParts = segment.split('/');
    if (slashParts.length > 2) {
      throw new Error(`Invalid cron segment "${segment}"`);
    }
    const rangePart = slashParts[0]!;
    const step = slashParts.length === 2 ? Number(slashParts[1]) : 1;
    if (!Number.isInteger(step) || step <= 0) {
      throw new Error(`Invalid cron step in "${segment}"`);
    }

    let rangeStart: number;
    let rangeEnd: number;

    if (rangePart === '*') {
      rangeStart = min;
      rangeEnd = max;
    } else if (rangePart.includes('-')) {
      const dashParts = rangePart.split('-');
      if (dashParts.length !== 2) {
        throw new Error(`Invalid cron range "${rangePart}"`);
      }
      rangeStart = parseTokenValue(dashParts[0]!, min, max, aliases, false);
      rangeEnd = parseTokenValue(dashParts[1]!, min, max, aliases, false);
      if (mapSevenToZero && rangeEnd === 7) {
        for (let v = rangeStart; v <= 7; v += step) {
          result.add(v === 7 ? 0 : v);
        }
        continue;
      }
      if (rangeStart > rangeEnd) {
        throw new Error(`Cron range start > end in "${rangePart}"`);
      }
    } else {
      const single = parseTokenValue(rangePart, min, max, aliases, mapSevenToZero);
      if (slashParts.length === 1) {
        result.add(single);
        continue;
      }
      rangeStart = single;
      rangeEnd = max;
    }

    for (let v = rangeStart; v <= rangeEnd; v += step) {
      result.add(mapSevenToZero && v === 7 ? 0 : v);
    }
  }

  if (result.size === 0) {
    throw new Error(`Cron field "${field}" matched zero values`);
  }

  return {
    values: Array.from(result).sort((a, b) => a - b),
    isWildcard,
  };
}

/**
 * Parse a standard 5-field cron expression (`minute hour dayOfMonth month dayOfWeek`).
 */
export function parseCronExpression(cronExpr: string): ParsedCron {
  const fields = cronExpr.trim().split(/\s+/);
  if (fields.length !== 5) {
    throw new Error(`Expected 5-field cron expression, got "${cronExpr}"`);
  }

  const minuteField = parseCronField(fields[0]!, 0, 59);
  const hourField = parseCronField(fields[1]!, 0, 23);
  const domField = parseCronField(fields[2]!, 1, 31);
  const monthField = parseCronField(fields[3]!, 1, 12, MONTH_ALIASES);
  const dowField = parseCronField(fields[4]!, 0, 7, DOW_ALIASES, true);

  return {
    expression: cronExpr.trim(),
    minutes: minuteField.values,
    hours: hourField.values,
    daysOfMonth: new Set(domField.values),
    months: new Set(monthField.values),
    daysOfWeek: new Set(dowField.values),
    domWildcard: domField.isWildcard,
    dowWildcard: dowField.isWildcard,
  };
}

function zonedWallUtcMs(utcMs: number, timeZone: string): number {
  const p = getZonedDateParts(new Date(utcMs), timeZone);
  return Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, 0, 0);
}

/**
 * Resolve a wall-clock `(year, month, day, hour, minute)` in `timeZone` to all matching
 * UTC `Date` instants (sorted ascending). Returns `[]` when the wall-clock time falls
 * inside a DST spring-forward gap, and 2 instants during a DST fall-back fold.
 */
export function wallClockToUtcCandidates(
  year: number,
  month: number,
  day: number,
  hour: number,
  minute: number,
  timeZone: string,
): Date[] {
  const targetWallMs = Date.UTC(year, month - 1, day, hour, minute, 0, 0);
  const offset1 = zonedWallUtcMs(targetWallMs, timeZone) - targetWallMs;
  const guess1 = targetWallMs - offset1;
  const offset2 = zonedWallUtcMs(guess1, timeZone) - guess1;
  const guess2 = targetWallMs - offset2;

  const probeOffsets = [0, -3_600_000, 3_600_000, -1_800_000, 1_800_000];
  const seen = new Set<number>();
  const matches: Date[] = [];

  for (const delta of probeOffsets) {
    const candidateMs = guess2 + delta;
    if (seen.has(candidateMs)) {
      continue;
    }
    const p = getZonedDateParts(new Date(candidateMs), timeZone);
    if (
      p.year === year &&
      p.month === month &&
      p.day === day &&
      p.hour === hour &&
      p.minute === minute &&
      p.second === 0
    ) {
      seen.add(candidateMs);
      matches.push(new Date(candidateMs));
    }
  }

  return matches.sort((a, b) => a.getTime() - b.getTime());
}

function doesCalendarDayMatch(parsed: ParsedCron, year: number, month: number, day: number): boolean {
  if (!parsed.months.has(month)) {
    return false;
  }
  const dow = new Date(Date.UTC(year, month - 1, day)).getUTCDay();
  if (parsed.domWildcard && parsed.dowWildcard) {
    return true;
  }
  if (parsed.domWildcard) {
    return parsed.daysOfWeek.has(dow);
  }
  if (parsed.dowWildcard) {
    return parsed.daysOfMonth.has(day);
  }
  return parsed.daysOfMonth.has(day) || parsed.daysOfWeek.has(dow);
}

/**
 * Compute the earliest `Date` strictly greater than `afterDate` matching `cronExpr`
 * in the explicit IANA `timeZone`, handling DST spring-forward gaps and fall-back folds cleanly.
 */
export function nextCronRunAfter(
  cronExpr: string,
  timeZone: string,
  afterDate: Date = new Date(),
): Date {
  getFormatter(timeZone);
  const parsed = parseCronExpression(cronExpr);

  const afterMs = afterDate.getTime();
  const startParts = getZonedDateParts(afterDate, timeZone);

  let cursorUtcDay = Date.UTC(startParts.year, startParts.month - 1, startParts.day);
  const maxDaysToSearch = 366 * 8;

  for (let i = 0; i < maxDaysToSearch; i++) {
    const d = new Date(cursorUtcDay);
    const year = d.getUTCFullYear();
    const month = d.getUTCMonth() + 1;
    const day = d.getUTCDate();

    if (!parsed.months.has(month)) {
      cursorUtcDay = Date.UTC(year, month, 1);
      continue;
    }

    if (doesCalendarDayMatch(parsed, year, month, day)) {
      const isStartDay = year === startParts.year && month === startParts.month && day === startParts.day;
      const minHour = isStartDay ? Math.max(0, startParts.hour - 1) : 0;

      for (const hour of parsed.hours) {
        if (hour < minHour) {
          continue;
        }
        for (const minute of parsed.minutes) {
          if (isStartDay && hour === startParts.hour && minute < startParts.minute) {
            continue;
          }
          const candidates = wallClockToUtcCandidates(year, month, day, hour, minute, timeZone);
          for (const candidate of candidates) {
            if (candidate.getTime() > afterMs) {
              return candidate;
            }
          }
        }
      }
    }

    cursorUtcDay += 86_400_000;
  }

  throw new Error(`No matching cron run found within 8 years for "${cronExpr}" in "${timeZone}"`);
}

/**
 * Estimate the minimum interval in minutes between consecutive executions of `cronExpr`
 * by sampling upcoming occurrences in `timeZone`.
 */
export function estimateMinCronIntervalMinutes(
  cronExpr: string,
  timeZone: string,
  fromDate: Date = new Date(),
): number {
  let prev = nextCronRunAfter(cronExpr, timeZone, fromDate);
  let minMinutes = Number.POSITIVE_INFINITY;
  const maxSamples = 32;
  const maxHorizonMs = fromDate.getTime() + 14 * 86_400_000;

  for (let i = 0; i < maxSamples; i++) {
    const next = nextCronRunAfter(cronExpr, timeZone, prev);
    const diffMinutes = (next.getTime() - prev.getTime()) / 60_000;
    if (diffMinutes < minMinutes) {
      minMinutes = diffMinutes;
      if (minMinutes <= 1) {
        return minMinutes;
      }
    }
    if (next.getTime() > maxHorizonMs) {
      break;
    }
    prev = next;
  }

  return minMinutes;
}
