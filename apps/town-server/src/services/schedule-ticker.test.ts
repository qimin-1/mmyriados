/**
 * Misfire consumption for agent schedules.
 *
 * The schema and console have carried SKIP / RUN_LATEST / RUN_ALL since V7.2, but
 * the ticker never read the column: a schedule that missed several slots (restart,
 * emergency stop, a late tick) fired exactly once and moved on. These tests pin the
 * three policies, the grace window that keeps ordinary tick jitter on the normal
 * path, and that the ticker no longer double-counts runs_completed.
 */
import { describe, expect, it, vi } from 'vitest';
import { ScheduleTicker } from './schedule-ticker.js';

interface Row {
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
  per_run_token_budget: number;
  next_run_at: Date;
  version: number;
  misfire: string;
  timezone: string | null;
  enabled?: boolean;
  paused_by_zone?: boolean;
}

interface EventRow {
  targetAgentId: string;
  coalesceKey: string;
  payload: Record<string, unknown>;
}

interface RunRow {
  scheduleId: string;
  rev: number;
  plannedAt: Date;
  status: string;
}

function makeRow(overrides: Partial<Row> = {}): Row {
  return {
    schedule_id: 'sched-1',
    schedule_kind: 'USER_CUSTOM',
    target_agent_id: 'agent-1',
    zone_id: 'zone.citadel',
    trigger_mode: 'CRON_REPEAT',
    cron_expr: null,
    base_interval_sec: 60,
    current_backoff_factor: 1,
    consecutive_noop_runs: 0,
    runs_completed: 0,
    max_runs: null,
    wake_reason: 'USER_CUSTOM',
    per_run_token_budget: 12000,
    next_run_at: new Date('2026-01-01T10:00:00.000Z'),
    version: 1,
    misfire: 'RUN_LATEST',
    timezone: 'UTC',
    enabled: true,
    paused_by_zone: false,
    ...overrides,
  };
}

function harness(rows: Row[], now: Date) {
  const state = new Map(rows.map((r) => [r.schedule_id, { ...r }]));
  const events: EventRow[] = [];
  const runs: RunRow[] = [];
  const scheduleUpdates: Array<{ sql: string; values: unknown[] }> = [];

  const query = vi.fn(async (sql: string, values: unknown[] = []) => {
    const trimmed = sql.trimStart();
    if (trimmed.startsWith('SELECT config_value_json FROM system_configs')) {
      return { rows: [], rowCount: 0 };
    }
    if (trimmed.startsWith('SELECT schedule_id') && sql.includes('FROM agent_schedules')) {
      const due = [...state.values()]
        .filter(
          (r) =>
            r.enabled !== false &&
            r.paused_by_zone !== true &&
            r.next_run_at.getTime() <= now.getTime(),
        )
        .sort((a, b) => a.next_run_at.getTime() - b.next_run_at.getTime());
      return { rows: due.map((r) => ({ ...r })), rowCount: due.length };
    }
    if (trimmed.startsWith('UPDATE agent_schedules')) {
      scheduleUpdates.push({ sql, values });
      const row = state.get(String(values[0]));
      if (row) {
        const enableMatch = /SET enabled = FALSE/.test(sql);
        if (enableMatch) row.enabled = false;
        else if (values.length >= 2) row.next_run_at = values[1] as Date;
      }
      return { rows: [], rowCount: 1 };
    }
    if (trimmed.startsWith('INSERT INTO event_queue')) {
      events.push({
        targetAgentId: String(values[0]),
        coalesceKey: String(values[1]),
        payload: JSON.parse(String(values[2])) as Record<string, unknown>,
      });
      return { rows: [], rowCount: 1 };
    }
    if (trimmed.startsWith('INSERT INTO schedule_runs')) {
      runs.push({
        scheduleId: String(values[0]),
        rev: Number(values[1]),
        plannedAt: values[2] as Date,
        status: String(values[3] ?? (/SKIPPED/.test(sql) ? 'SKIPPED' : 'STARTED')),
      });
      return { rows: [], rowCount: 1 };
    }
    return { rows: [], rowCount: 0 };
  });

  const client = { query, release: vi.fn() };
  const pool = {
    query,
    connect: vi.fn(async () => client),
  };
  const hub = {
    pushCyberPulse: vi.fn(),
    publishAlert: vi.fn(),
  };
  const ticker = new ScheduleTicker({
    pool: pool as never,
    wsHub: hub as never,
    ownerTimezone: 'UTC',
    now: () => now,
  });
  return { ticker, events, runs, state, scheduleUpdates };
}

describe('ScheduleTicker misfire consumption', () => {
  it('RUN_ALL replays every missed occurrence once with distinct coalesce keys', async () => {
    const now = new Date('2026-01-01T10:11:30.000Z');
    const { ticker, events, runs, state } = harness([makeRow({ misfire: 'RUN_ALL', next_run_at: new Date('2026-01-01T10:06:00.000Z') })], now);

    const fired = await ticker.tick();

    expect(fired).toBe(6);
    expect(events).toHaveLength(6);
    expect(new Set(events.map((e) => e.coalesceKey)).size).toBe(6);
    expect(events.map((e) => e.payload['scheduledFor'])).toEqual([
      '2026-01-01T10:06:00.000Z',
      '2026-01-01T10:07:00.000Z',
      '2026-01-01T10:08:00.000Z',
      '2026-01-01T10:09:00.000Z',
      '2026-01-01T10:10:00.000Z',
      '2026-01-01T10:11:00.000Z',
    ]);
    for (const e of events) {
      expect(e.payload['misfirePolicy']).toBe('RUN_ALL');
      expect(e.payload['missedCount']).toBe(6);
    }
    expect(runs).toHaveLength(6);
    expect(runs.every((r) => r.status === 'STARTED')).toBe(true);
    expect(state.get('sched-1')!.next_run_at.toISOString()).toBe('2026-01-01T10:12:30.000Z');
    expect(state.get('sched-1')!.runs_completed).toBe(0);
    expect(state.get('sched-1')!.enabled).not.toBe(false);
  });

  it('SKIP drops every missed occurrence, records SKIPPED rows, and advances past now', async () => {
    const now = new Date('2026-01-01T10:11:30.000Z');
    const { ticker, events, runs, state } = harness([makeRow({ misfire: 'SKIP', next_run_at: new Date('2026-01-01T10:06:00.000Z') })], now);

    const fired = await ticker.tick();

    expect(fired).toBe(0);
    expect(events).toHaveLength(0);
    expect(runs).toHaveLength(6);
    expect(runs.every((r) => r.status === 'SKIPPED')).toBe(true);
    expect(runs.map((r) => r.plannedAt.toISOString())).toEqual([
      '2026-01-01T10:06:00.000Z',
      '2026-01-01T10:07:00.000Z',
      '2026-01-01T10:08:00.000Z',
      '2026-01-01T10:09:00.000Z',
      '2026-01-01T10:10:00.000Z',
      '2026-01-01T10:11:00.000Z',
    ]);
    expect(state.get('sched-1')!.next_run_at.toISOString()).toBe('2026-01-01T10:12:30.000Z');
    expect(state.get('sched-1')!.runs_completed).toBe(0);
    expect(state.get('sched-1')!.enabled).not.toBe(false);
  });

  it('RUN_LATEST emits one wake for the most recent missed occurrence', async () => {
    const now = new Date('2026-01-01T10:03:30.000Z');
    const { ticker, events, runs, state } = harness([makeRow({ misfire: 'RUN_LATEST' })], now);

    const fired = await ticker.tick();

    expect(fired).toBe(1);
    expect(events).toHaveLength(1);
    expect(events[0]!.coalesceKey).toBe('schedule:sched-1');
    expect(events[0]!.payload['scheduledFor']).toBe('2026-01-01T10:03:00.000Z');
    expect(events[0]!.payload['misfirePolicy']).toBe('RUN_LATEST');
    expect(events[0]!.payload['missedCount']).toBe(4);
    expect(runs).toHaveLength(1);
    expect(runs[0]!.plannedAt.toISOString()).toBe('2026-01-01T10:03:00.000Z');
    expect(state.get('sched-1')!.next_run_at.toISOString()).toBe('2026-01-01T10:04:30.000Z');
  });

  it('keeps runs within the grace window on the normal single-event path', async () => {
    const now = new Date('2026-01-01T10:01:00.000Z'); // 60s late, grace is 120s
    const { ticker, events, runs } = harness(
      [makeRow({ misfire: 'RUN_ALL', next_run_at: new Date('2026-01-01T10:00:00.000Z') })],
      now,
    );

    const fired = await ticker.tick();

    expect(fired).toBe(1);
    expect(events).toHaveLength(1);
    expect(events[0]!.coalesceKey).toBe('schedule:sched-1');
    expect(events[0]!.payload['misfirePolicy']).toBeUndefined();
    expect(runs).toHaveLength(1);
    expect(runs[0]!.status).toBe('STARTED');
  });

  it('RUN_ALL honours max_runs remaining', async () => {
    const now = new Date('2026-01-01T10:11:30.000Z');
    const { ticker, events, state } = harness([makeRow({ misfire: 'RUN_ALL', max_runs: 2, next_run_at: new Date('2026-01-01T10:06:00.000Z') })], now);

    const fired = await ticker.tick();

    expect(fired).toBe(2);
    expect(events).toHaveLength(2);
    expect(new Set(events.map((e) => e.coalesceKey)).size).toBe(2);
    expect(state.get('sched-1')!.next_run_at.toISOString()).toBe('2026-01-01T10:12:30.000Z');
  });

  it('retires a misfired DELAY_ONCE schedule after the single wake', async () => {
    const now = new Date('2026-01-01T12:00:00.000Z');
    const { ticker, events, runs, state } = harness(
      [
        makeRow({
          trigger_mode: 'DELAY_ONCE',
          base_interval_sec: null,
          misfire: 'RUN_LATEST',
          next_run_at: new Date('2026-01-01T10:00:00.000Z'),
        }),
      ],
      now,
    );

    const fired = await ticker.tick();

    expect(fired).toBe(1);
    expect(events).toHaveLength(1);
    expect(events[0]!.payload['scheduledFor']).toBe('2026-01-01T10:00:00.000Z');
    expect(runs).toHaveLength(1);
    expect(state.get('sched-1')!.enabled).toBe(false);
  });

  it('cron schedules step by cron expression when replaying misfires', async () => {
    const now = new Date('2026-01-01T10:16:00.000Z');
    const { ticker, events, runs } = harness(
      [
        makeRow({
          cron_expr: '*/5 * * * *',
          base_interval_sec: null,
          misfire: 'RUN_ALL',
          next_run_at: new Date('2026-01-01T10:00:00.000Z'),
        }),
      ],
      now,
    );

    const fired = await ticker.tick();

    expect(fired).toBe(4);
    expect(events.map((e) => e.payload['scheduledFor'])).toEqual([
      '2026-01-01T10:00:00.000Z',
      '2026-01-01T10:05:00.000Z',
      '2026-01-01T10:10:00.000Z',
      '2026-01-01T10:15:00.000Z',
    ]);
    expect(runs).toHaveLength(4);
  });

  it('RUN_LATEST still picks the newest missed slot when the window exceeds the replay cap', async () => {
    const now = new Date('2026-01-01T12:01:00.000Z');
    const { ticker, events, state } = harness(
      [makeRow({ misfire: 'RUN_LATEST', next_run_at: new Date('2026-01-01T10:00:00.000Z') })],
      now,
    );

    const fired = await ticker.tick();

    expect(fired).toBe(1);
    expect(events).toHaveLength(1);
    expect(events[0]!.payload['scheduledFor']).toBe('2026-01-01T12:01:00.000Z');
    expect(events[0]!.payload['missedCount']).toBe(122);
    expect(state.get('sched-1')!.next_run_at.toISOString()).toBe('2026-01-01T12:02:00.000Z');
  });
});
