/**
 * Two dispatches for one task must not both run it.
 *
 * Measured on the live town: events 6841 and 6842 were both `PROCESSING` and both
 * carried task 48bcf58f. Each handler loaded the row while it still said QUEUED,
 * each passed the idempotency guard in `runTask`, and each ran the loop. The task
 * re-read its own campaign blackboard hop after hop — 15 turns in the checkpoint,
 * `tokens_consumed` still 0 because neither run ever settled — and the console
 * showed one task that looked busy and would never finish.
 *
 * The fix moves the decision into the write. `claimTask` transitions only from
 * QUEUED/DISPATCHED and reports whether it won; a loser returns before touching
 * the zone, the agent or the model.
 */
import { describe, expect, it, vi } from 'vitest';

import { claimTask } from './task-executor-repo.js';

describe('claiming a task', () => {
  it('only claims from a state that is available to run', async () => {
    const queries: string[] = [];
    const pool = {
      query: vi.fn(async (sql: string) => {
        queries.push(sql);
        return { rows: [{ task_id: 't1' }], rowCount: 1 };
      }),
    };

    const won = await claimTask(pool as never, 't1');

    expect(won).toBe(true);
    // The transition itself has to be the guard: a read-then-write cannot be
    // atomic, which is exactly how two runs started on one task.
    expect(queries[0]).toContain("status IN ('QUEUED', 'DISPATCHED')");
    expect(queries[0]).toContain('RETURNING task_id');
  });

  it('reports a loss instead of pretending to own the task', async () => {
    const pool = {
      query: vi.fn(async () => ({ rows: [], rowCount: 0 })),
    };

    const won = await claimTask(pool as never, 't1');

    // A caller that ignores this runs the task a second time.
    expect(won).toBe(false);
  });
});
