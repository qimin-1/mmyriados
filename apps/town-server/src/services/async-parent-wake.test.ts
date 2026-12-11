/**
 * Waking a parent has to queue its dispatch in the same breath.
 *
 * The first version set `status = 'QUEUED'` and returned. Nothing enqueued a
 * `TASK_DISPATCH`, and the only consumer that picks up a QUEUED task with no event is
 * the boot-time recovery sweep — so the wake worked exactly once per restart.
 *
 * Measured live right after that commit: task 8249e057 sat in QUEUED with zero
 * covering events, having just been woken from WAITING_ASYNC. The earlier verification
 * passed because the restart that tested it also ran boot recovery, which dispatched
 * the row and hid the gap.
 */
import { describe, expect, it, vi } from 'vitest';

import { sweepOrphanedAsyncParents, wakeAsyncParentsOfTerminalTask } from './async-parent-wake.js';

const WOKEN = {
  task_id: 'parent-1',
  target_zone_id: 'zone.citadel',
  assigned_agent_id: 'foundry-architect',
};

/** Records every statement so the dispatch INSERT can be found. */
function poolReturning(rows: unknown[]) {
  const statements: Array<{ sql: string; params: unknown[] }> = [];
  return {
    statements,
    query: vi.fn(async (sql: string, params: unknown[] = []) => {
      statements.push({ sql, params });
      if (sql.includes('UPDATE tasks p')) return { rows, rowCount: rows.length };
      return { rows: [], rowCount: 0 };
    }),
  };
}

describe('waking an async parent', () => {
  it('queues a TASK_DISPATCH for every task it moves to QUEUED', async () => {
    const pool = poolReturning([WOKEN]);

    const out = await wakeAsyncParentsOfTerminalTask(pool as never, 'child-1', {
      note: 'child COMPLETED',
    });

    expect(out.woken).toBe(1);
    const insert = pool.statements.find((s) => s.sql.includes('INSERT INTO event_queue'));
    expect(insert, 'a woken task with no dispatch waits for the next restart').toBeDefined();
    expect(insert?.sql).toContain("'TASK_DISPATCH'");
    // The payload has to name the task, or the dispatcher has nothing to run.
    expect(String(insert?.params[1])).toContain('"taskId":"parent-1"');
    expect(String(insert?.params[1])).toContain('"targetZoneId":"zone.citadel"');
    // Addressed to the agent that was parked on it.
    expect(insert?.params[0]).toBe('foundry-architect');
  });

  it('queues a dispatch from the orphan sweep too', async () => {
    const pool = poolReturning([WOKEN]);

    const out = await sweepOrphanedAsyncParents(pool as never);

    expect(out.woken).toBe(1);
    const insert = pool.statements.find((s) => s.sql.includes('INSERT INTO event_queue'));
    expect(insert, 'swept rows need a dispatch for the same reason').toBeDefined();
    expect(String(insert?.params[1])).toContain('"fromAsyncParentWake":true');
  });

  it('does not dispatch when nothing was woken', async () => {
    const pool = poolReturning([]);

    const out = await wakeAsyncParentsOfTerminalTask(pool as never, 'child-1');

    expect(out.woken).toBe(0);
    expect(pool.statements.some((s) => s.sql.includes('INSERT INTO event_queue'))).toBe(false);
  });
});
