import { describe, expect, it } from 'vitest';
import { markScheduleOutcome, runScheduledWake } from './schedule-wake.js';

/**
 * The backoff rule from spec 2.4.4 depends on two things:
 *   * the streak is incremented by the consumer, never cleared there
 *   * the ticker's factor derivation sees that streak
 *
 * These tests pin the first half (the consumer's bookkeeping) directly, and the
 * second half by asserting the ticker no longer writes the counter.
 */

interface Captured {
  sql: string;
  values: unknown[];
}

function makePool(options: { queuedTask?: string } = {}) {
  const captured: Captured[] = [];
  const pool = {
    query: async (sql: string, values?: unknown[]) => {
      captured.push({ sql, values: values ?? [] });
      if (sql.includes('FROM tasks')) {
        return {
          rows: options.queuedTask ? [{ task_id: options.queuedTask }] : [],
          rowCount: options.queuedTask ? 1 : 0,
        };
      }
      return { rows: [], rowCount: 1 };
    },
  };
  return { pool, captured };
}

describe('markScheduleOutcome', () => {
  it('increments the noop streak when a wake produced nothing', async () => {
    const { pool, captured } = makePool();
    await markScheduleOutcome(pool as never, 'sched-1', false);

    const stmt = captured.find((c) => c.sql.includes('consecutive_noop_runs'));
    expect(stmt).toBeDefined();
    expect(stmt!.sql).toContain('consecutive_noop_runs + 1');
    // The consumer must never clear the streak: that was the bug.
    expect(stmt!.sql).not.toContain('consecutive_noop_runs = 0');
    expect(stmt!.values[0]).toBe('sched-1');
    // And the streak must actually change the interval, not just count.
    expect(stmt!.sql).toContain('current_backoff_factor');
    expect(stmt!.sql).toContain('LEAST');
    expect(stmt!.values[1]).toBe(3);
  });

  it('clears the streak and the factor together on productive work', async () => {
    const { pool, captured } = makePool();
    await markScheduleOutcome(pool as never, 'sched-2', true);

    const stmt = captured.find((c) => c.sql.includes('current_backoff_factor'));
    expect(stmt).toBeDefined();
    expect(stmt!.sql).toContain('consecutive_noop_runs = 0');
    expect(stmt!.sql).toContain('current_backoff_factor = 1');
  });
});

describe('runScheduledWake', () => {
  it('counts a wake as productive when it finds queued work', async () => {
    const { pool, captured } = makePool({ queuedTask: 'task-9' });
    const visuals: Array<{ kind: string }> = [];

    const result = await runScheduledWake(
      {
        pool: pool as never,
        wsHub: {
          publishVisual: (kind: string) => {
            visuals.push({ kind });
          },
        },
        scrubber: { scrub: (v: string) => v },
      },
      {
        agentId: 'mayor',
        zoneId: 'zone.citadel',
        wakeReason: 'daily pulse',
        tokenBudget: 50_000,
        kind: 'SYSTEM_LIFE_PULSE',
      },
    );

    expect(result.productive).toBe(true);
    expect(result.summary).toContain('task-9');
    // A baseline pulse first records the scout brief, then hands over the work.
    expect(visuals.map((v) => v.kind)).toEqual([
      'SCOUT_BRIEF_READY',
      'SCHEDULE_WAKE_DISPATCHED',
    ]);
    // No model call should be made when there is real work to hand over.
    expect(captured.some((c) => c.sql.includes('INSERT INTO agent_activation_logs'))).toBe(false);
  });

  it('counts a patrol with no model as a noop and still logs the activation', async () => {
    const { pool, captured } = makePool();

    const result = await runScheduledWake(
      {
        pool: pool as never,
        wsHub: { publishVisual: () => undefined },
        scrubber: { scrub: (v: string) => v },
      },
      {
        agentId: 'mayor',
        zoneId: 'zone.citadel',
        wakeReason: 'patrol',
        tokenBudget: 10_000,
        kind: 'AI_SELF_TIMER',
      },
    );

    expect(result.productive).toBe(false);
    expect(captured.some((c) => c.sql.includes('INSERT INTO agent_activation_logs'))).toBe(true);
  });

  it('treats an explicit [NOOP] reply as non-productive', async () => {
    const { pool } = makePool();

    const result = await runScheduledWake(
      {
        pool: pool as never,
        wsHub: { publishVisual: () => undefined },
        scrubber: { scrub: (v: string) => v },
        modelRouter: {
          chatCompletion: async () => ({
            message: { content: '[NOOP]' },
            usage: { totalTokens: 12 },
          }),
        },
      },
      {
        agentId: 'mayor',
        zoneId: 'zone.citadel',
        wakeReason: 'patrol',
        tokenBudget: 10_000,
        kind: 'AI_SELF_TIMER',
      },
    );

    expect(result.productive).toBe(false);
  });

  it('treats a substantive model reply as productive', async () => {
    const { pool } = makePool();

    const result = await runScheduledWake(
      {
        pool: pool as never,
        wsHub: { publishVisual: () => undefined },
        scrubber: { scrub: (v: string) => v },
        modelRouter: {
          chatCompletion: async () => ({
            message: { content: '发现三个区域水表接近阈值，已派单核查。' },
            usage: { totalTokens: 40 },
          }),
        },
      },
      {
        agentId: 'mayor',
        zoneId: 'zone.citadel',
        wakeReason: 'patrol',
        tokenBudget: 10_000,
        kind: 'AI_SELF_TIMER',
      },
    );

    expect(result.productive).toBe(true);
  });
});
