/**
 * P0-8: an unroutable model parks the task instead of feeding the healing ladder.
 *
 * The ladder repairs *work*. A town with no enabled CHAT model produced, on the
 * live database, 64 `Heal repair for:` children under a single gate task, every one
 * of them unassigned and every one of them failing for the same missing model. A
 * park-and-resume pair is the honest response: nothing is retried until a model is
 * actually routable, and then the task goes back in the queue once.
 */
import { describe, expect, it, vi } from 'vitest';
import {
  MAX_MODEL_PARK_ATTEMPTS,
  MODEL_PARK_REASON,
  hasRoutableChatModel,
  isNoHealthyModelError,
  parkTaskForModel,
  releaseAgentForModel,
  resumeModelParkedTasks,
} from './model-park.js';
import { createModelResumeHook } from './model-resume-wiring.js';

interface Call {
  readonly sql: string;
  readonly values?: unknown[];
}

function poolStub(options: {
  routable?: boolean;
  parked?: Array<{ task_id: string; assigned_agent_id: string | null; attempts: number }>;
} = {}) {
  const calls: Call[] = [];
  const pool = {
    query: vi.fn(async (sql: string, values?: unknown[]) => {
      calls.push({ sql, values });
      if (sql.includes('FROM api_models')) {
        return { rows: options.routable ? [{ '?column?': 1 }] : [], rowCount: options.routable ? 1 : 0 };
      }
      if (sql.includes("objective_spec->>'parkedReason'")) {
        const rows = options.parked ?? [];
        return { rows, rowCount: rows.length };
      }
      return { rows: [], rowCount: 0 };
    }),
  } as never;
  return { pool, calls };
}

function queueStub() {
  const enqueued: Array<Record<string, unknown>> = [];
  return {
    enqueued,
    queue: {
      enqueueEvent: async (_pool: unknown, input: Record<string, unknown>) => {
        enqueued.push(input);
        return { eventId: 1 };
      },
    } as never,
  };
}

describe('P0-8 model park', () => {
  it('parks with the reason and counts the attempt without dispatching', async () => {
    const { pool, calls } = poolStub();
    await parkTaskForModel(pool, 'task-1', 'No healthy CHAT model available');

    expect(calls).toHaveLength(1);
    expect(calls[0]!.sql).toContain("status = 'QUEUED'");
    expect(calls[0]!.values).toEqual(['task-1', MODEL_PARK_REASON, 'No healthy CHAT model available']);
    // The own key is only parked, never reset: a resumed task keeps its count.
    expect(calls[0]!.sql).toContain("'modelParkAttempts'");
    /*
     * Both jsonb arguments are cast explicitly. Without the cast Postgres cannot
     * infer a type for `$2` inside `jsonb_build_object`, and the whole UPDATE fails
     * with "could not determine data type of parameter $2" — measured live, where
     * the park never fired and the task kept being re-dispatched.
     */
    expect(calls[0]!.sql).toContain('$2::text');
    expect(calls[0]!.sql).toContain('$3::text');
  });

  it('frees the worker, but never a worker parked on quota or approval', async () => {
    const { pool, calls } = poolStub();
    await releaseAgentForModel(pool, 'worker-1');
    expect(calls[0]!.sql).toContain("lifecycle_state = 'IDLE'");
    expect(calls[0]!.sql).toContain('SUSPENDED_QUOTA');
    expect(calls[0]!.sql).toContain('SUSPENDED_APPROVAL');
  });

  it('answers whether any CHAT model is routable, using the router own four conditions', async () => {
    expect(await hasRoutableChatModel(poolStub({ routable: true }).pool)).toBe(true);
    expect(await hasRoutableChatModel(poolStub({ routable: false }).pool)).toBe(false);

    const { pool, calls } = poolStub({ routable: true });
    await hasRoutableChatModel(pool);
    // Enabled model, enabled endpoint, no live cooldown. Missing any one of them
    // makes the router throw before it sends a request, so the probe must match.
    expect(calls[0]!.sql).toContain("m.model_kind = 'CHAT'");
    expect(calls[0]!.sql).toContain('m.enabled');
    expect(calls[0]!.sql).toContain('e.enabled');
    expect(calls[0]!.sql).toContain('cooldown_until');
  });

  it('does not touch the queue while no model is routable', async () => {
    const { pool, calls } = poolStub({ routable: false });
    const { queue, enqueued } = queueStub();
    const report = await resumeModelParkedTasks(pool, queue);

    expect(report).toEqual({ resumed: 0, isolated: 0, skippedNoModel: true });
    expect(enqueued).toHaveLength(0);
    // One query: the routability probe. Nothing is even read from tasks.
    expect(calls).toHaveLength(1);
  });

  it('re-dispatches parked tasks once a model is routable', async () => {
    const { pool, calls } = poolStub({
      routable: true,
      parked: [
        { task_id: 'task-1', assigned_agent_id: 'worker-1', attempts: 2 },
        { task_id: 'task-2', assigned_agent_id: null, attempts: 0 },
      ],
    });
    const { queue, enqueued } = queueStub();
    const report = await resumeModelParkedTasks(pool, queue);

    expect(report).toEqual({ resumed: 2, isolated: 0, skippedNoModel: false });
    expect(enqueued).toHaveLength(2);
    expect(enqueued[0]!['eventType']).toBe('TASK_DISPATCH');
    expect(enqueued[1]).not.toHaveProperty('targetAgentId');
    // The marker is cleared so the next failure is judged on its own merits.
    expect(calls.some((c) => c.sql.includes("objective_spec - 'parkedReason'"))).toBe(true);
  });

  it('isolates a task that has already been parked the maximum number of times', async () => {
    const { pool, calls } = poolStub({
      routable: true,
      parked: [
        { task_id: 'task-1', assigned_agent_id: 'worker-1', attempts: MAX_MODEL_PARK_ATTEMPTS },
      ],
    });
    const { queue, enqueued } = queueStub();
    const report = await resumeModelParkedTasks(pool, queue);

    expect(report).toEqual({ resumed: 0, isolated: 1, skippedNoModel: false });
    expect(enqueued).toHaveLength(0);
    expect(calls.some((c) => c.sql.includes("status = 'FAILED_ESCALATED'"))).toBe(true);
  });

  it('the ticker hook reports the resume count, not the isolate count', async () => {
    const { pool } = poolStub({
      routable: true,
      parked: [{ task_id: 'task-1', assigned_agent_id: 'worker-1', attempts: 0 }],
    });
    const { queue } = queueStub();
    const count = await createModelResumeHook(pool, queue)();
    expect(count).toBe(1);
  });

  it('recognises the router error by name, so a second copy of the class still parks', () => {
    // Constructed without importing the router: this is the shape a `dist` copy of
    // the same class has from the server's point of view.
    const fromDist = Object.assign(new Error('No healthy CHAT model available'), {
      name: 'NoHealthyModelError',
    });
    expect(isNoHealthyModelError(fromDist)).toBe(true);
    expect(isNoHealthyModelError(new Error('something else'))).toBe(false);
    expect(isNoHealthyModelError(null)).toBe(false);
    expect(isNoHealthyModelError('NoHealthyModelError')).toBe(false);
  });
});
