const TIME_RANGE_RE = /^(\d{2}):(\d{2})-(\d{2}):(\d{2})$/;

/**
 * Return `YYYY-MM-DD` for `now` in the specified IANA `ownerTimezone`.
 */
export function ownerDateString(ownerTimezone: string, now: Date = new Date()): string {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: ownerTimezone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(now);
}

function parseMinutesOfDay(hourStr: string, minuteStr: string, spec: string): number {
  const hour = Number(hourStr);
  const minute = Number(minuteStr);
  if (!Number.isInteger(hour) || hour < 0 || hour > 23 || !Number.isInteger(minute) || minute < 0 || minute > 59) {
    throw new Error(`Invalid quiet hours specification: "${spec}"`);
  }
  return hour * 60 + minute;
}

function getOwnerMinutesOfDay(ownerTimezone: string, now: Date): number {
  const parts = new Intl.DateTimeFormat('en-GB', {
    timeZone: ownerTimezone,
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  }).formatToParts(now);

  const hourPart = parts.find((p) => p.type === 'hour')?.value;
  const minutePart = parts.find((p) => p.type === 'minute')?.value;
  if (hourPart === undefined || minutePart === undefined) {
    throw new Error(`Failed to resolve hour/minute in timezone "${ownerTimezone}"`);
  }
  return Number(hourPart) * 60 + Number(minutePart);
}

/**
 * Check whether `now` falls inside `quietHoursSpec` (e.g. `"23:30-08:00"`) in `ownerTimezone`.
 * Supports overnight wraparound ranges as well as same-day ranges.
 */
export function isQuietHours(
  quietHoursSpec: string,
  ownerTimezone: string,
  now: Date = new Date(),
): boolean {
  const trimmed = quietHoursSpec.trim();
  if (trimmed.length === 0 || trimmed.toLowerCase() === 'off') {
    return false;
  }

  const match = TIME_RANGE_RE.exec(trimmed);
  if (!match) {
    throw new Error(`Invalid quiet hours format "${quietHoursSpec}", expected "HH:MM-HH:MM"`);
  }

  const startMin = parseMinutesOfDay(match[1]!, match[2]!, quietHoursSpec);
  const endMin = parseMinutesOfDay(match[3]!, match[4]!, quietHoursSpec);
  if (startMin === endMin) {
    return false;
  }

  const currentMin = getOwnerMinutesOfDay(ownerTimezone, now);
  if (startMin < endMin) {
    return currentMin >= startMin && currentMin < endMin;
  }
  return currentMin >= startMin || currentMin < endMin;
}
