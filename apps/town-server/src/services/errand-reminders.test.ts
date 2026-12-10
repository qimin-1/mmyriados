/**
 * P1-11: the errand ledger reminds before a due date, and rolls a repeating item
 * forward after it — once per offset, not once per tick.
 *
 * `computeNextDueAt` understood lunar dates and leap months from the start, but it
 * ran only at creation: a yearly birthday reminded the first year and then went
 * silent, and a repeating item kept its original due date forever.
 *
 * The idempotency matters as much as the reminder: the ticker fires every minute, so
 * a naive implementation would send sixty reminders on the day one is due.
 */
import { describe, expect, it, vi } from 'vitest';
import { sweepErrands } from './errand-reminders.js';

interface Call {
  readonly sql: string;
  readonly values?: unknown[];
}

function row(overrides: Record<string, unknown> = {}) {
  return {
    item_id: '11111111-1111-4111-8111-111111111111',
    category: 'BIRTHDAY_ANNIV',
    title: '妈妈的生日',
    calendar_type: 'SOLAR',
    recurrence_rule: 'YEARLY',
    lunar_month: null,
    lunar_day: null,
    is_leap_month: false,
    next_due_at: new Date('2026-12-17T01:00:00Z'),
    advance_remind_days: [7, 3, 0],
    auto_errand_policy: 'REMIND_ONLY',
    status: 'UPCOMING',
    notes_json: {},
    ...overrides,
  };
}

function poolFor(rows: Array<Record<string, unknown>>, calls: Call[] = []) {
  return {
    query: vi.fn(async (sql: string, values?: unknown[]) => {
      calls.push({ sql, values });
      if (sql.includes('FROM life_concierge_items')) return { rows, rowCount: rows.length };
      return { rows: [], rowCount: 0 };
    }),
  } as never;
}

function hub() {
  const alerts: Array<{ kind: string; frame: Record<string, unknown> }> = [];
  const visual: Array<{ kind: string; frame: Record<string, unknown> }> = [];
  return {
    alerts,
    visual,
    impl: {
      publishAlert(kind: string, frame: Record<string, unknown>): void {
        alerts.push({ kind, frame });
      },
      publishVisual(kind: string, frame: Record<string, unknown>): void {
        visual.push({ kind, frame });
      },
    },
  };
}

describe('P1-11 errand reminders', () => {
  it('reminds at the 7-day offset and records that it did', async () => {
    const calls: Call[] = [];
    const h = hub();
    // 2026-12-10 is exactly 7 days before 2026-12-17.
    const result = await sweepErrands({
      pool: poolFor([row()], calls),
      ownerTimezone: 'Asia/Shanghai',
      wsHub: h.impl,
      now: () => new Date('2026-12-10T02:00:00Z'),
    });

    expect(result.reminded).toBe(1);
    expect(h.alerts.some((a) => a.kind === 'ERRAND_REMINDER')).toBe(true);
    const update = calls.find((c) => c.sql.includes('remindedOffsets'));
    expect(update).toBeDefined();
  });

  it('does not remind twice for the same offset', async () => {
    const calls: Call[] = [];
    const h = hub();
    const result = await sweepErrands({
      pool: poolFor([row({ notes_json: { remindedOffsets: [7] } })], calls),
      ownerTimezone: 'Asia/Shanghai',
      wsHub: h.impl,
      now: () => new Date('2026-12-10T02:00:00Z'),
    });

    expect(result.reminded).toBe(0);
    expect(h.alerts).toHaveLength(0);
  });

  it('does not remind on a day that is not an offset', async () => {
    const h = hub();
    const result = await sweepErrands({
      pool: poolFor([row()]),
      ownerTimezone: 'Asia/Shanghai',
      wsHub: h.impl,
      // 5 days before, not in {7,3,0}.
      now: () => new Date('2026-12-12T02:00:00Z'),
    });
    expect(result.reminded).toBe(0);
  });

  it('rolls a yearly item forward once it is past due', async () => {
    const calls: Call[] = [];
    const h = hub();
    const result = await sweepErrands({
      pool: poolFor(
        [row({ next_due_at: new Date('2026-12-01T01:00:00Z'), notes_json: { remindedOffsets: [7, 3, 0] } })],
        calls,
      ),
      ownerTimezone: 'Asia/Shanghai',
      wsHub: h.impl,
      now: () => new Date('2026-12-10T02:00:00Z'),
    });

    expect(result.advanced).toBe(1);
    const advance = calls.find((c) => c.sql.includes('next_due_at = $2'));
    expect(advance).toBeDefined();
    // The cleared offsets are what let next year's reminders fire.
    expect(calls.some((c) => c.sql.includes("notes_json - 'remindedOffsets'"))).toBe(true);
    expect(h.visual.some((v) => v.kind === 'ERRAND_ROLLED_FORWARD')).toBe(true);
  });

  it('closes a one-off item instead of rolling it', async () => {
    const calls: Call[] = [];
    const result = await sweepErrands({
      pool: poolFor(
        [row({ recurrence_rule: 'ONCE', next_due_at: new Date('2026-12-01T01:00:00Z') })],
        calls,
      ),
      ownerTimezone: 'Asia/Shanghai',
      wsHub: hub().impl,
      now: () => new Date('2026-12-10T02:00:00Z'),
    });

    expect(result.advanced).toBe(0);
    expect(calls.some((c) => c.sql.includes("status = 'DONE'"))).toBe(true);
  });

  it('dispatches an AUTO_DELEGATE item on its earliest offset, not on the due day', async () => {
    const calls: Call[] = [];
    const dispatch = vi.fn(async () => ({ ok: true, taskId: 'task-1' }));
    const result = await sweepErrands({
      pool: poolFor([row({ auto_errand_policy: 'AUTO_DELEGATE' })], calls),
      ownerTimezone: 'Asia/Shanghai',
      wsHub: hub().impl,
      dispatchErrand: dispatch,
      now: () => new Date('2026-12-10T02:00:00Z'),
    });

    expect(result.dispatched).toBe(1);
    expect(dispatch).toHaveBeenCalledOnce();
  });

  it('a REMIND_ONLY item is never dispatched', async () => {
    const dispatch = vi.fn(async () => ({ ok: true }));
    const result = await sweepErrands({
      pool: poolFor([row({ auto_errand_policy: 'REMIND_ONLY' })]),
      ownerTimezone: 'Asia/Shanghai',
      wsHub: hub().impl,
      dispatchErrand: dispatch,
      now: () => new Date('2026-12-10T02:00:00Z'),
    });
    expect(result.dispatched).toBe(0);
    expect(dispatch).not.toHaveBeenCalled();
  });

  it('reads a lunar item and still rolls it forward', async () => {
    const calls: Call[] = [];
    const result = await sweepErrands({
      pool: poolFor(
        [
          row({
            calendar_type: 'LUNAR',
            lunar_month: 8,
            lunar_day: 15,
            next_due_at: new Date('2025-10-06T01:00:00Z'),
            notes_json: { remindedOffsets: [7, 3, 0] },
          }),
        ],
        calls,
      ),
      ownerTimezone: 'Asia/Shanghai',
      wsHub: hub().impl,
      now: () => new Date('2026-12-10T02:00:00Z'),
    });

    // A past lunar date must advance, not stay stale.
    expect(result.advanced).toBe(1);
  });
});
