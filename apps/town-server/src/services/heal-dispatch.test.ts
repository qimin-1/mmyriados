/**
 * Regression: an L1 heal must enqueue the dispatch that carries it out.
 *
 * The bug: `heal()` set the task back to QUEUED and bumped the counter, then
 * returned. Nothing dispatched it, and no timer scans the queue, so the task
 * waited forever. Four foundry wishes were parked this way for thirteen hours
 * while their dispatch events read DONE, their agent read IDLE and the zone had
 * a free slot — every surface looked healthy.
 */
import { describe, expect, it, vi } from 'vitest';

import { SelfHealingService } from './self-healing.js';

interface Recorded {
  readonly sql: string;
  readonly params: unknown[];
}

function fakePool(row: Record<string, unknown> | null) {
  const recorded: Recorded[] = [];
  const pool = {
    query: vi.fn(async (sql: string, params?: unknown[]) => {
      recorded.push({ sql, params: params ?? [] });
      if (sql.includes('SELECT task_id, title')) {
        return { rows: row ? [row] : [], rowCount: row ? 1 : 0 };
      }
      return { rows: [], rowCount: 1 };
    }),
  };
  return { pool: pool as never, recorded };
}

function fakeHub() {
  return { publishVisual: vi.fn(), publishAlert: vi.fn() };
}

function makeService(pool: unknown, hub: unknown, extra: Record<string, unknown> = {}) {
  return new SelfHealingService({
    pool,
    wsHub: hub,
    scrubber: { scrub: (input: string) => input },
    ownerTimezone: 'Asia/Shanghai',
    l1MaxRetries: 3,
    maxManagerReworks: 3,
    ...extra,
  } as never);
}

const baseTask = {
  task_id: '11111111-1111-4111-8111-111111111111',
  title: 'probe',
  status: 'QUEUED',
  l1_retry_count: 0,
  rework_count: 0,
  target_zone_id: 'zone.foundry',
  assigned_agent_id: 'foundry-architect',
};

describe('L1 heal', () => {
  it('enqueues a TASK_DISPATCH, not just a status change', async () => {
    const { pool, recorded } = fakePool(baseTask);
    const service = makeService(pool, fakeHub());

    const outcome = await service.heal(baseTask.task_id);
    expect(outcome.level).toBe('L1_RETRY');
    expect(outcome.escalated).toBe(false);

    const setsQueued = recorded.find((entry) =>
      entry.sql.replace(/\s+/g, ' ').includes("SET status = 'QUEUED'"),
    );
    expect(setsQueued).toBeDefined();

    const dispatch = recorded.find((entry) =>
      entry.sql.replace(/\s+/g, ' ').includes("VALUES ('TASK_DISPATCH'"),
    );
    expect(dispatch).toBeDefined();
    // It must target the task's own agent and name this task.
    expect(dispatch!.params[0]).toBe('foundry-architect');
    expect(String(dispatch!.params[1])).toContain(baseTask.task_id);
    expect(String(dispatch!.params[1])).toContain('fromHealL1');
  });

  it('escalates instead of retrying once the ladder is spent', async () => {
    const { pool, recorded } = fakePool({ ...baseTask, l1_retry_count: 3, rework_count: 3 });
    const service = makeService(pool, fakeHub());

    const outcome = await service.heal(baseTask.task_id);
    expect(outcome.escalated).toBe(true);
    // An escalation must not also queue the task for another run.
    expect(
      recorded.some((entry) => entry.sql.replace(/\s+/g, ' ').includes("VALUES ('TASK_DISPATCH'")),
    ).toBe(false);
  });
});
