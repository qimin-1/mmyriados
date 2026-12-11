/**
 * A task in QUEUED with nothing queued to run it must be found on the clock.
 *
 * The boot-time recovery sweep covers this shape exactly once. A task that reaches
 * QUEUED *after* boot — woken from WAITING_ASYNC, released from a quota park, re-queued
 * by a heal — has no periodic consumer at all: the event queue only delivers events
 * that exist, and a QUEUED row without one is invisible to everything.
 *
 * Measured live: right after fixing the async-parent wake to enqueue its dispatch, a
 * planted row sat in QUEUED with zero covering events for seventy seconds across a
 * full ticker interval. Nothing noticed. That is also how the earlier wake bug stayed
 * hidden — the restart that verified it also ran boot recovery.
 */
import { describe, expect, it, vi } from 'vitest';

import { QUEUED_GRACE_SECONDS, redispatchStrandedQueuedTasks } from './queued-redispatch.js';

describe('re-dispatching stranded QUEUED tasks', () => {
  it('queues a dispatch per uncovered task and skips parked or unassigned ones', async () => {
    const statements: Array<{ sql: string; params: unknown[] }> = [];
    const pool = {
      query: vi.fn(async (sql: string, params: unknown[] = []) => {
        statements.push({ sql, params });
        return { rows: [{ task_id: 't1' }], rowCount: 1 };
      }),
    };

    const out = await redispatchStrandedQueuedTasks(pool as never);

    expect(out.redispatched).toBe(1);
    const sql = statements[0]?.sql ?? '';
    // A parked task waits for a condition, not for an event: re-dispatching spins.
    expect(sql).toContain("COALESCE(t.objective_spec->>'parkedReason', '') = ''");
    // With no assigned agent `runTask` returns immediately, so a dispatch only burns
    // a retry. The boot sweep closes those; this pass leaves them alone.
    expect(sql).toContain('t.assigned_agent_id IS NOT NULL');
    // Only rows nothing already covers.
    expect(sql).toContain("eq.status IN ('PENDING', 'PROCESSING')");
    expect(sql).toContain("'TASK_DISPATCH'");
  });

  it('waits out a grace window so a creator mid-write is not double-dispatched', async () => {
    const statements: Array<{ sql: string; params: unknown[] }> = [];
    const pool = {
      query: vi.fn(async (sql: string, params: unknown[] = []) => {
        statements.push({ sql, params });
        return { rows: [], rowCount: 0 };
      }),
    };

    await redispatchStrandedQueuedTasks(pool as never);

    // The status write and the event enqueue happen in sequence in every creator; a
    // sweep landing between them would add a second dispatch for the same task.
    expect(QUEUED_GRACE_SECONDS).toBeGreaterThanOrEqual(60);
    expect(statements[0]?.params[0]).toBe(QUEUED_GRACE_SECONDS);
  });

  it('reports zero when every QUEUED task already has a dispatch', async () => {
    const pool = {
      query: vi.fn(async () => ({ rows: [], rowCount: 0 })),
    };

    const out = await redispatchStrandedQueuedTasks(pool as never);

    expect(out.redispatched).toBe(0);
  });
});
