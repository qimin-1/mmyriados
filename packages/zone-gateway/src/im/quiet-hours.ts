/**
 * Quiet-hours evaluation.
 *
 * The window is expressed in the owner's timezone as "HH:MM-HH:MM" and may wrap
 * midnight (23:30-08:00 is the default). Comparisons use wall-clock minutes, so
 * there is no date arithmetic and no DST edge case to get wrong.
 */

export interface QuietWindow {
  startMinutes: number;
  endMinutes: number;
}

function toMinutes(hourText: string, minuteText: string): number | null {
  const hour = Number(hourText);
  const minute = Number(minuteText);
  if (!Number.isInteger(hour) || !Number.isInteger(minute)) return null;
  if (hour < 0 || hour > 23 || minute < 0 || minute > 59) return null;
  return hour * 60 + minute;
}

export function parseQuietHours(spec: string): QuietWindow | null {
  const text = spec.trim();
  const dash = text.indexOf('-');
  if (dash <= 0) return null;

  const left = text.slice(0, dash).trim();
  const right = text.slice(dash + 1).trim();
  const leftColon = left.indexOf(':');
  const rightColon = right.indexOf(':');
  if (leftColon <= 0 || rightColon <= 0) return null;

  const startMinutes = toMinutes(left.slice(0, leftColon), left.slice(leftColon + 1));
  const endMinutes = toMinutes(right.slice(0, rightColon), right.slice(rightColon + 1));
  if (startMinutes === null || endMinutes === null) return null;
  if (startMinutes === endMinutes) return null;

  return { startMinutes, endMinutes };
}

/** Minutes since local midnight for a given instant and IANA timezone. */
export function localMinutes(instant: Date, timeZone: string): number {
  const formatter = new Intl.DateTimeFormat('en-GB', {
    timeZone,
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  });
  const parts = formatter.formatToParts(instant);
  let hour = 0;
  let minute = 0;
  for (const part of parts) {
    if (part.type === 'hour') hour = Number(part.value) % 24;
    if (part.type === 'minute') minute = Number(part.value);
  }
  return hour * 60 + minute;
}

/** True when `instant` falls inside the window, handling midnight wrap. */
export function isQuietNow(window: QuietWindow, instant: Date, timeZone: string): boolean {
  const now = localMinutes(instant, timeZone);
  if (window.startMinutes < window.endMinutes) {
    return now >= window.startMinutes && now < window.endMinutes;
  }
  // Wraps midnight: quiet if late OR early.
  return now >= window.startMinutes || now < window.endMinutes;
}
