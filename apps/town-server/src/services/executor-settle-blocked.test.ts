/**
 * A blocked task with no reviewer used to tell a mayor who never heard it.
 *
 * Measured live: the settlement branch refused to complete the task (good) but
 * queued a `USER_DIRECTIVE` with no `directiveText`, so the dispatcher dropped
 * it as "empty directive", left the worker in VERIFY_PENDING and re-queued the
 * same blocked task forever. These tests pin the three pieces that were missing:
 * a deliverable escalation, a released worker, and a bounded number of reworks.
 */
import { describe, expect, it, vi } from 'vitest';

import {
  MAX_UNREVIEWED_REWORKS,
  objectiveSpecIsEmpty,
  parkUnreviewedBlocked,
} from './executor-settle.js';

function harness() {
  const queries: Array<{ sql: string; params: unknown[] }> = [];
  const events: Array<Record<string, unknown>> = [];
  const released: string[] = [];
  const degraded: string[] = [];
  return {
    queries,
    events,
    released,
    degraded,
    deps: {
      pool: {
        query: vi.fn(async (sql: string, params: unknown[]) => {
          queries.push({ sql, params });
          return { rows: [] };
        }),
      },
      eventQueue: {
        enqueueEvent: vi.fn(async (_pool: unknown, input: Record<string, unknown>) => {
          events.push(input);
          return { eventId: 1 };
        }),
      },
      releaseAgent: async (_pool: unknown, agentId: string) => {
        released.push(agentId);
      },
      reportDegraded: (detail: string) => {
        degraded.push(detail);
      },
    } as never,
  };
}

describe('parkUnreviewedBlocked', () => {
  it('returns the task for rework with an escalation the dispatcher can deliver', async () => {
    const h = harness();

    await parkUnreviewedBlocked(h.deps, {
      taskId: 'task-1',
      agentId: 'worker-1',
      replyText: '当前任务目标为空，无法安全执行，我未进行任何操作。',
      reworkCount: 0,
    });

    // QUEUED, not COMPLETED, and the report is kept for the rework.
    expect(h.queries).toHaveLength(1);
    expect(h.queries[0]!.params[2]).toBe('QUEUED');
    expect(String(h.queries[0]!.sql)).toContain('lastBlockedReport');

    // The directive text is what made the old escalation die as "empty directive".
    const payload = h.events[0]!['payload'] as Record<string, unknown>;
    expect(payload['kind']).toBe('UNREVIEWED_BLOCKED');
    expect(typeof payload['directiveText']).toBe('string');
    expect(String(payload['directiveText'])).toContain('无法安全执行');

    // The worker is not left sitting on a task it just refused.
    expect(h.released).toEqual(['worker-1']);
  });

  it('parks the task for a person at the rework cap instead of looping forever', async () => {
    const h = harness();

    await parkUnreviewedBlocked(h.deps, {
      taskId: 'task-2',
      agentId: 'worker-2',
      replyText: '无法执行',
      reworkCount: MAX_UNREVIEWED_REWORKS - 1,
    });

    expect(h.queries[0]!.params[2]).toBe('SUSPENDED_HUMAN_ASSIST');
    expect(String(h.queries[0]!.sql)).toContain('parkedReason');
    // A parked task must not be redispatched by the 120s queued sweep.
    expect(String(h.queries[0]!.sql)).toContain('UNREVIEWED_BLOCKED');
    expect(h.released).toEqual(['worker-2']);
  });
});

describe('objectiveSpecIsEmpty', () => {
  const poolFor = (spec: unknown) => ({ query: async () => ({ rows: [{ objective_spec: spec }] }) }) as never;

  it('treats {} and null as empty', async () => {
    expect(await objectiveSpecIsEmpty(poolFor({}), 't')).toBe(true);
    expect(await objectiveSpecIsEmpty(poolFor(null), 't')).toBe(true);
  });

  it('does not treat a real objective as empty', async () => {
    expect(await objectiveSpecIsEmpty(poolFor({ objective: 'read the log' }), 't')).toBe(false);
  });
});

describe('the escalation names why it parked', () => {
  it('says the objective was empty', async () => {
    const h = harness();

    await parkUnreviewedBlocked(h.deps, {
      taskId: 'task-3',
      agentId: 'worker-3',
      replyText: '',
      reworkCount: 0,
      cause: 'EMPTY_OBJECTIVE',
    });

    const payload = h.events[0]!['payload'] as Record<string, unknown>;
    expect(String(payload['directiveText'])).toContain('目标为空');
    expect(h.released).toEqual(['worker-3']);
  });
});
