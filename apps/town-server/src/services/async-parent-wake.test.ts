/**
 * Waking a parent has to queue its dispatch in the same breath — one statement.
 *
 * The first version set `status = 'QUEUED'` and returned, enqueuing nothing. The only
 * consumer that picks up a QUEUED task with no event is the boot-time recovery sweep,
 * so the wake worked exactly once per restart. Measured live right after that commit:
 * task 8249e057 sat in QUEUED with zero covering events, having just been woken from
 * WAITING_ASYNC. The verification passed because the restart that tested it also ran
 * boot recovery, which dispatched the row and hid the gap.
 *
 * The second version enqueued as a separate statement. A failure between the two leaves
 * the same invisible row, so both now do it in one CTE — the INSERT selects from the
 * UPDATE's RETURNING, and the two cannot come apart.
 */
import { describe, expect, it, vi } from 'vitest';

import { sweepOrphanedAsyncParents, wakeAsyncParentsOfTerminalTask } from './async-parent-wake.js';

/** Records every statement so the shape can be inspected. */
function poolReturning(taskIds: readonly string[]) {
  const statements: Array<{ sql: string; params: unknown[] }> = [];
  return {
    statements,
    query: vi.fn(async (sql: string, params: unknown[] = []) => {
      statements.push({ sql, params });
      return { rows: taskIds.map((id) => ({ task_id: id })), rowCount: taskIds.length };
    }),
  };
}

describe('waking an async parent', () => {
  it('moves the parent and queues its dispatch in one statement', async () => {
    const pool = poolReturning(['parent-1']);

    const out = await wakeAsyncParentsOfTerminalTask(pool as never, 'child-1', {
      note: 'child COMPLETED',
    });

    expect(out.woken).toBe(1);
    // One round trip: a second statement is a window where the task is QUEUED with
    // nothing to run it.
    expect(pool.statements).toHaveLength(1);
    const sql = pool.statements[0]!.sql;
    expect(sql).toContain('WITH woken AS');
    expect(sql).toContain("UPDATE tasks p");
    expect(sql).toContain("SET status = 'QUEUED'");
    expect(sql).toContain("INSERT INTO event_queue");
    expect(sql).toContain("'TASK_DISPATCH'");
    // The dispatch is addressed to whoever was parked on the task.
    expect(sql).toContain('woken.assigned_agent_id');
    // And names the task, or the dispatcher has nothing to run.
    expect(sql).toContain("'taskId', woken.task_id");
  });

  it('does the same from the orphan sweep', async () => {
    const pool = poolReturning(['parent-2']);

    const out = await sweepOrphanedAsyncParents(pool as never);

    expect(out.woken).toBe(1);
    expect(pool.statements).toHaveLength(1);
    const sql = pool.statements[0]!.sql;
    expect(sql).toContain('WITH swept AS');
    expect(sql).toContain("INSERT INTO event_queue");
    expect(sql).toContain('fromAsyncParentWake');
    // The orphan case must still only look at rows whose reference is dead.
    expect(sql).toContain("c.status IN ('COMPLETED', 'FAILED_ESCALATED')");
  });

  it('matches both reference shapes an agent can park on', async () => {
    const pool = poolReturning([]);

    await wakeAsyncParentsOfTerminalTask(pool as never, 'child-1');

    // `register_async_job('<taskId>')` and `register_async_job('heal-l3-repair:<id>')`
    // are both "wake me when this finishes".
    expect(pool.statements[0]!.params).toContain('child-1');
    expect(pool.statements[0]!.sql).toContain('heal-l3-repair:');
  });

  it('reports zero and writes nothing when no parent is waiting', async () => {
    const pool = poolReturning([]);

    const out = await wakeAsyncParentsOfTerminalTask(pool as never, 'child-1');

    expect(out.woken).toBe(0);
    // Still one statement — the CTE simply matched nothing.
    expect(pool.statements).toHaveLength(1);
  });
});
