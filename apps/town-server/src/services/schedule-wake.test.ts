import { describe, expect, it } from 'vitest';
import * as wakeModule from './schedule-wake.js';
import { runScheduledWake } from './schedule-wake.js';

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

describe('the no-op streak has exactly one owner (F14)', () => {
  it('no longer exports a producer-side backoff update', () => {
    /*
     * This module used to export `markScheduleOutcome`, which doubled the factor up to
     * 16 on its own while the chrono engine also advanced the same row from the same
     * streak. One empty run then counted twice and the two caps disagreed. The engine's
     * `recordRunOutcome` is the single owner, so the export must be gone.
     */
    expect('markScheduleOutcome' in wakeModule).toBe(false);
  });
});

describe('runScheduledWake', () => {
  it('counts a wake as productive only after the executor took the queued task', async () => {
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
        // F13: finding the row is not the work; the hand-off is.
        dispatchQueuedTask: async () => true,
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

  it('does not claim output when the executor refused the queued task (F13)', async () => {
    const { pool } = makePool({ queuedTask: 'task-refused' });

    const result = await runScheduledWake(
      {
        pool: pool as never,
        wsHub: { publishVisual: () => undefined },
        scrubber: { scrub: (v: string) => v },
        dispatchQueuedTask: async () => false,
      },
      {
        agentId: 'mayor',
        zoneId: 'zone.citadel',
        wakeReason: 'daily pulse',
        tokenBudget: 50_000,
        kind: 'SYSTEM_LIFE_PULSE',
      },
    );

    expect(result.productive).toBe(false);
    expect(result.summary).toContain('task-refused');
    expect(result.summary).toContain('not dispatched');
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
