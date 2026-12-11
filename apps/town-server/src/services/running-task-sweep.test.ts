/**
 * A task can claim to be running while nothing runs it.
 *
 * Measured on the live town: a restart interrupted a task, leaving
 * `tasks.status = 'RUNNING'`; the event carrying it was put back in the queue by
 * the stale-event sweep and delivered a second time; `runTask` saw RUNNING,
 * took its idempotency guard, and returned without doing anything; the drain
 * marked the event DONE. From that moment no row in the database referenced the
 * task again. Two tasks sat that way for eight hours with zero tokens spent —
 * one with its worker already IDLE, one with the worker parked in DISPATCHED.
 *
 * The two behaviours pinned here are the ones that make the sweep safe to run
 * every minute on a live server:
 *
 *   * it only fires when every liveness signal is silent at once, so a slow
 *     model mid-hop (a 180s call, a lease renewed every 15s, a checkpoint
 *     written every step) is never disturbed;
 *   * it never touches a run this process is holding in memory, whatever the
 *     rows look like.
 */
import { describe, expect, it, vi } from 'vitest';

import { RUNNING_SILENT_SECONDS, sweepSilentRunningTasks } from './running-task-sweep.js';

interface QueryResult {
  rows: unknown[];
  rowCount: number;
}

/**
 * A pool whose answers are scripted per statement, so the SQL under test can be
 * inspected: `seen` collects every statement and its parameters.
 */
function poolWith(handler: (sql: string, params: unknown[]) => QueryResult) {
  const seen: Array<{ sql: string; params: unknown[] }> = [];
  return {
    seen,
    query: vi.fn(async (sql: string, params: unknown[] = []) => {
      seen.push({ sql, params });
      return handler(sql, params);
    }),
  } as never;
}

function queueWith() {
  const events: Array<{ eventType: string; targetAgentId?: string; payload: unknown }> = [];
  return {
    events,
    enqueueEvent: vi.fn(async (_pool: unknown, input: never) => {
      events.push(input);
      return { eventId: events.length };
    }),
  };
}

const CANDIDATE = {
  task_id: 'task-1',
  assigned_agent_id: 'worker-1',
  target_zone_id: 'zone.citadel',
};

describe('the silent-RUNNING sweep', () => {
  it('requires every liveness signal to be silent before it acts', async () => {
    const pool = poolWith((sql) => {
      if (sql.includes('FROM tasks t')) return { rows: [CANDIDATE], rowCount: 1 };
      return { rows: [], rowCount: 1 };
    });
    const queue = queueWith();

    await sweepSilentRunningTasks(pool, queue as never);

    const select = (pool as never as { seen: Array<{ sql: string; params: unknown[] }> }).seen.find(
      (s) => s.sql.includes('FROM tasks t'),
    );
    // Three independent guards, each of which alone must keep a live run safe:
    // a renewed lease, a fresh checkpoint, or a queued dispatch.
    expect(select?.sql).toContain('zone_leases');
    expect(select?.sql).toContain('zl.expires_at > NOW()');
    expect(select?.sql).toContain('task_checkpoints');
    expect(select?.sql).toContain("tc.updated_at > NOW() - ($1 * INTERVAL '1 second')");
    expect(select?.sql).toContain('event_queue');
    expect(select?.sql).toContain("eq.status IN ('PENDING', 'PROCESSING')");
    // The window has to be far longer than a model hop, not a guess near it.
    expect(RUNNING_SILENT_SECONDS).toBeGreaterThanOrEqual(300);
  });

  it('moves the task to QUEUED before it enqueues, or the retry repeats the leak', async () => {
    const order: string[] = [];
    const pool = {
      query: vi.fn(async (sql: string) => {
        if (sql.includes('FROM tasks t')) {
          order.push('select');
          return { rows: [CANDIDATE], rowCount: 1 };
        }
        if (sql.includes("UPDATE tasks SET status = 'QUEUED'")) {
          order.push('to-queued');
          return { rows: [{ task_id: 'task-1' }], rowCount: 1 };
        }
        if (sql.includes('UPDATE agents')) {
          order.push('free-agent');
          return { rows: [{ agent_id: 'worker-1' }], rowCount: 1 };
        }
        return { rows: [], rowCount: 0 };
      }),
    };
    const queue = {
      enqueueEvent: vi.fn(async () => {
        order.push('enqueue');
        return { eventId: 1 };
      }),
    };

    const out = await sweepSilentRunningTasks(pool as never, queue as never);

    // runTask only accepts QUEUED/DISPATCHED: an event delivered while the row
    // still says RUNNING hits the same guard and is marked done again.
    expect(order).toEqual(['select', 'to-queued', 'free-agent', 'enqueue']);
    expect(out.requeued).toBe(1);
    expect(out.agentsFreed).toBe(1);
    expect(queue.enqueueEvent).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        eventType: 'TASK_DISPATCH',
        targetAgentId: 'worker-1',
        payload: expect.objectContaining({ taskId: 'task-1', recoveredFromSilentRunning: true }),
      }),
    );
  });

  it('never touches a run this process is holding', async () => {
    const pool = poolWith((sql) => {
      if (sql.includes('FROM tasks t')) return { rows: [CANDIDATE], rowCount: 1 };
      return { rows: [], rowCount: 1 };
    });
    const queue = queueWith();

    const out = await sweepSilentRunningTasks(pool, queue as never, {
      liveAgentIds: new Set(['worker-1']),
    });

    expect(out.requeued).toBe(0);
    expect(queue.enqueueEvent).not.toHaveBeenCalled();
  });

  it('closes a task whose worker no longer exists instead of leaving it RUNNING', async () => {
    const pool = poolWith((sql) => {
      if (sql.includes('FROM tasks t')) {
        return { rows: [{ ...CANDIDATE, assigned_agent_id: null }], rowCount: 1 };
      }
      if (sql.includes('FAILED_ESCALATED')) {
        return { rows: [{ task_id: 'task-1' }], rowCount: 1 };
      }
      return { rows: [], rowCount: 0 };
    });
    const queue = queueWith();

    const out = await sweepSilentRunningTasks(pool, queue as never);

    expect(out.orphansReleased).toBe(1);
    // Nothing can run it, so re-dispatching would only burn retry attempts.
    expect(queue.enqueueEvent).not.toHaveBeenCalled();
  });

  it('does nothing when the status update loses a race to a real dispatch', async () => {
    const pool = poolWith((sql) => {
      if (sql.includes('FROM tasks t')) return { rows: [CANDIDATE], rowCount: 1 };
      // Zero rows: another writer moved the task off RUNNING first.
      return { rows: [], rowCount: 0 };
    });
    const queue = queueWith();

    const out = await sweepSilentRunningTasks(pool, queue as never);

    expect(out.requeued).toBe(0);
    expect(queue.enqueueEvent).not.toHaveBeenCalled();
  });
});
