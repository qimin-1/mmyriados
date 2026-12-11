/**
 * Gap 11 — a tap reached the sentinel and stopped there.
 *
 * Both clients posted `[SCREEN_TAP] …` as a chat message to `sentinel`. The sentinel is a
 * watcher: no desktop control, no parked task, so the message was acknowledged and
 * forgotten, and the worker in `SUSPENDED_HUMAN_ASSIST` never learned the owner clicked.
 *
 * `registerScreenTap` is the route's whole behaviour: find the parked task, append the
 * coordinates to its handoff queue, wake its executor.
 */
import { describe, expect, it, vi } from 'vitest';

import { registerScreenTap } from './screen-tap.js';

/** A pool that answers the task lookup and records the update. */
function makePool(options: {
  task?: { task_id: string; assigned_agent_id: string | null } | null;
}) {
  const queries: Array<{ sql: string; params: unknown[] }> = [];
  const pool = {
    query: vi.fn(async (sql: string, params: unknown[] = []) => {
      const text = sql.replace(/\s+/g, ' ').trim();
      queries.push({ sql: text, params });
      if (text.startsWith('SELECT task_id')) {
        return { rows: options.task ? [options.task] : [], rowCount: options.task ? 1 : 0 };
      }
      return { rows: [], rowCount: 1 };
    }),
  };
  return { pool: pool as never, queries };
}

function makeEnqueue() {
  const events: Array<Record<string, unknown>> = [];
  const enqueue = vi.fn(async (frame: Record<string, unknown>) => {
    events.push(frame);
    return { eventId: events.length };
  });
  return { enqueue: enqueue as never, events };
}

describe('recording a tap', () => {
  it('finds the parked task and dispatches its assignee', async () => {
    const { pool, queries } = makePool({
      task: { task_id: 't-1', assigned_agent_id: 'worker-1' },
    });
    const { enqueue, events } = makeEnqueue();

    const result = await registerScreenTap(pool, enqueue, {
      zoneId: 'zone.a',
      xPercent: 40,
      yPercent: 60,
    });

    expect(result.ok).toBe(true);
    expect(result.taskId).toBe('t-1');
    expect(result.agentId).toBe('worker-1');

    // The tap was written to the task, not sent as a chat line.
    const update = queries.find((q) => q.sql.startsWith('UPDATE tasks'));
    expect(update).toBeDefined();
    expect(update!.sql).toContain('screenTaps');

    // And the executor was woken, at priority 100 — the same shape OTP delivery uses.
    expect(events).toHaveLength(1);
    expect(events[0]!['eventType']).toBe('TASK_DISPATCH');
    expect(events[0]!['targetAgentId']).toBe('worker-1');
    expect(events[0]!['priority']).toBe(100);
  });

  it('clamps a coordinate outside the frame', async () => {
    const { pool, queries } = makePool({
      task: { task_id: 't-1', assigned_agent_id: 'worker-1' },
    });
    const { enqueue } = makeEnqueue();

    await registerScreenTap(pool, enqueue, { zoneId: 'zone.a', xPercent: 180, yPercent: -20 });

    const update = queries.find((q) => q.sql.startsWith('UPDATE tasks'))!;
    expect(update.params[1]).toBe(100);
    expect(update.params[2]).toBe(0);
  });

  it('refuses when nothing is parked, rather than recording a tap nobody reads', async () => {
    const { pool } = makePool({ task: null });
    const { enqueue, events } = makeEnqueue();

    const result = await registerScreenTap(pool, enqueue, {
      zoneId: 'zone.empty',
      xPercent: 10,
      yPercent: 10,
    });

    expect(result.ok).toBe(false);
    expect(result.reason).toContain('no task is waiting');
    expect(events).toHaveLength(0);
  });

  it('honours an explicit task id over the newest in the zone', async () => {
    const { pool, queries } = makePool({
      task: { task_id: 't-explicit', assigned_agent_id: 'worker-2' },
    });
    const { enqueue } = makeEnqueue();

    await registerScreenTap(pool, enqueue, {
      zoneId: 'zone.a',
      xPercent: 5,
      yPercent: 5,
      taskId: 't-explicit',
    });

    const lookup = queries[0]!;
    expect(lookup.sql).toContain('task_id = $1');
    expect(lookup.params[0]).toBe('t-explicit');
  });

  it('still records the tap when the task has no assignee', async () => {
    // An orphaned task is still the owner's click; the coordinates are kept so whoever
    // picks it up sees them.
    const { pool, queries } = makePool({
      task: { task_id: 't-orphan', assigned_agent_id: null },
    });
    const { enqueue, events } = makeEnqueue();

    const result = await registerScreenTap(pool, enqueue, {
      zoneId: 'zone.a',
      xPercent: 1,
      yPercent: 1,
    });

    expect(result.ok).toBe(true);
    expect(result.agentId).toBeUndefined();
    expect(queries.some((q) => q.sql.startsWith('UPDATE tasks'))).toBe(true);
    expect(events).toHaveLength(0);
  });

  it('caps the retained taps so a stuck client cannot grow the row', async () => {
    const { pool, queries } = makePool({
      task: { task_id: 't-1', assigned_agent_id: 'worker-1' },
    });
    const { enqueue } = makeEnqueue();
    await registerScreenTap(pool, enqueue, { zoneId: 'zone.a', xPercent: 1, yPercent: 1 });

    const update = queries.find((q) => q.sql.startsWith('UPDATE tasks'))!;
    // The limit is the fourth parameter.
    expect(update.params[3]).toBe(20);
  });
});
