/**
 * P1-12: a quota-suspended task resumes when the owner's day rolls over, and an
 * orange soft stop asks a supervisor to inspect.
 *
 * Both were missing. The daily allowance is per owner-local day, but nothing resumed
 * a parked task at the boundary, so it waited until the owner noticed. And the orange
 * threshold only published a console event: the decision to release reserve budget
 * was never put to anyone who could make it.
 */
import { describe, expect, it, vi } from 'vitest';
import {
  releaseStaleQuotaSuspendedAgents,
  requestSoftStopInspection,
  resumeQuotaOnDayRoll,
} from './quota-lifecycle.js';

interface Call {
  readonly sql: string;
  readonly values?: unknown[];
}

function poolStub(options: {
  calls?: Call[];
  marker?: string | null;
  suspended?: Array<{ task_id: string; assigned_agent_id: string | null }>;
  taskRow?: Record<string, unknown> | null;
} = {}) {
  const calls = options.calls ?? [];
  return {
    query: vi.fn(async (sql: string, values?: unknown[]) => {
      calls.push({ sql, values });
      if (sql.includes("config_key = 'quota.last_resumed_day'") && sql.trimStart().startsWith('SELECT')) {
        return {
          rows: options.marker ? [{ config_value_json: options.marker }] : [],
          rowCount: options.marker ? 1 : 0,
        };
      }
      if (sql.includes("status = 'SUSPENDED_QUOTA'") && sql.trimStart().startsWith('SELECT')) {
        const rows = options.suspended ?? [];
        return { rows, rowCount: rows.length };
      }
      if (sql.includes('SELECT reviewer_agent_id')) {
        const row = options.taskRow;
        return { rows: row ? [row] : [], rowCount: row ? 1 : 0 };
      }
      if (sql.includes('INSERT INTO tasks')) {
        return { rows: [{ task_id: 'inspection-1' }], rowCount: 1 };
      }
      return { rows: [], rowCount: 0 };
    }),
  } as never;
}

function hub() {
  const alerts: Array<{ kind: string; frame: Record<string, unknown> }> = [];
  const visual: Array<{ kind: string; frame: Record<string, unknown> }> = [];
  return {
    alerts,
    visual,
    impl: {
      publishAlert(kind: string, frame: Record<string, unknown>): void {
        alerts.push({ kind, frame });
      },
      publishVisual(kind: string, frame: Record<string, unknown>): void {
        visual.push({ kind, frame });
      },
    },
  };
}

describe('P1-12 quota day rollover', () => {
  it('resumes every suspended task when the owner-local day changes', async () => {
    const calls: Call[] = [];
    const dispatch = vi.fn(async () => undefined);
    const resumed = await resumeQuotaOnDayRoll(
      poolStub({
        calls,
        marker: '2026-12-09',
        suspended: [{ task_id: 't1', assigned_agent_id: 'worker-1' }],
      }),
      'Asia/Shanghai',
      dispatch,
      new Date('2026-12-10T05:00:00+08:00'),
    );

    expect(resumed).toBe(1);
    expect(dispatch).toHaveBeenCalledWith(
      expect.objectContaining({ taskId: 't1', agentId: 'worker-1' }),
    );
    // The task goes back to the queue at dispatch priority.
    expect(calls.some((c) => c.sql.includes("status = 'QUEUED'"))).toBe(true);
  });

  it('does nothing on a second call in the same day', async () => {
    const dispatch = vi.fn(async () => undefined);
    const resumed = await resumeQuotaOnDayRoll(
      poolStub({ marker: '2026-12-10', suspended: [{ task_id: 't1', assigned_agent_id: 'a' }] }),
      'Asia/Shanghai',
      dispatch,
      new Date('2026-12-10T20:00:00+08:00'),
    );

    expect(resumed).toBe(0);
    expect(dispatch).not.toHaveBeenCalled();
  });

  it('marks the day even when nothing was suspended', async () => {
    const calls: Call[] = [];
    const resumed = await resumeQuotaOnDayRoll(
      poolStub({ calls, marker: '2026-12-09', suspended: [] }),
      'Asia/Shanghai',
      async () => undefined,
      new Date('2026-12-10T05:00:00+08:00'),
    );

    expect(resumed).toBe(0);
    // The marker is written so the next tick does not re-query the whole table.
    expect(calls.some((c) => c.sql.includes('INSERT INTO system_configs'))).toBe(true);
  });

  it('uses the owner timezone, not UTC, for the day boundary', async () => {
    /*
     * 2026-12-09T17:00Z is 2026-12-10 01:00 in Shanghai, so the day has changed for
     * the owner even though UTC is still on the 9th.
     */
    const dispatch = vi.fn(async () => undefined);
    const resumed = await resumeQuotaOnDayRoll(
      poolStub({ marker: '2026-12-09', suspended: [{ task_id: 't1', assigned_agent_id: 'a' }] }),
      'Asia/Shanghai',
      dispatch,
      new Date('2026-12-09T17:00:00Z'),
    );

    expect(resumed).toBe(1);
  });

  it('releases an agent stuck in SUSPENDED_QUOTA without a suspended task', async () => {
    const query = vi.fn(async (_sql: string, _values?: unknown[]) => ({
      rows: [{ agent_id: 'mayor' }],
      rowCount: 1,
    }));
    const released = await releaseStaleQuotaSuspendedAgents({ query } as never);

    expect(released).toBe(1);
    const sql = String(query.mock.calls[0]?.[0] ?? '');
    expect(sql).toContain("lifecycle_state = 'SUSPENDED_QUOTA'");
    expect(sql).toContain("NOT EXISTS");
    expect(sql).toContain("status = 'SUSPENDED_QUOTA'");
    // Clearing the stale pointer is what lets the roster see the agent as free.
    expect(sql).toContain('active_task_id = NULL');
  });

  it('sweeps stale suspended agents even when today\'s marker is already written', async () => {
    const calls: Call[] = [];
    const resumed = await resumeQuotaOnDayRoll(
      poolStub({ calls, marker: '2026-12-10', suspended: [] }),
      'Asia/Shanghai',
      async () => undefined,
      new Date('2026-12-10T20:00:00+08:00'),
    );

    expect(resumed).toBe(0);
    expect(calls.some((c) => c.sql.includes('UPDATE agents a'))).toBe(true);
    // Same-day calls must not rewrite the marker or re-dispatch anything.
    expect(calls.some((c) => c.sql.includes('INSERT INTO system_configs'))).toBe(false);
  });
});

describe('P1-12 orange soft stop inspection', () => {
  it('creates an inspection task for the reviewer and dispatches it', async () => {
    const dispatch = vi.fn(async () => undefined);
    const h = hub();

    const result = await requestSoftStopInspection(
      { pool: poolStub({ taskRow: { reviewer_agent_id: 'curator', title: 'build a zone', reserve_grants_used: 0 } }), wsHub: h.impl, enqueueDispatch: dispatch },
      { taskId: 'task-9', zoneId: 'zone.foundry', ratio: 1.05 },
    );

    expect(result.notified).toBe(true);
    expect(result.reviewerId).toBe('curator');
    expect(dispatch).toHaveBeenCalledOnce();
    expect(h.alerts.some((a) => a.kind === 'QUOTA_INSPECTION_REQUESTED')).toBe(true);
  });

  it('falls back to the mayor when the task has no reviewer', async () => {
    const dispatch = vi.fn(async () => undefined);
    const result = await requestSoftStopInspection(
      {
        pool: poolStub({ taskRow: { reviewer_agent_id: null, title: 'x', reserve_grants_used: 0 } }),
        wsHub: hub().impl,
        enqueueDispatch: dispatch,
      },
      { taskId: 'task-9', zoneId: 'zone.foundry', ratio: 1.02 },
    );

    expect(result.reviewerId).toBe('mayor');
    expect(dispatch).toHaveBeenCalledWith(expect.objectContaining({ agentId: 'mayor' }));
  });

  it('tells the supervisor when both reserve grants are already spent', async () => {
    const calls: Call[] = [];
    await requestSoftStopInspection(
      {
        pool: poolStub({ calls, taskRow: { reviewer_agent_id: 'curator', title: 'x', reserve_grants_used: 2 } }),
        wsHub: hub().impl,
        enqueueDispatch: async () => undefined,
      },
      { taskId: 'task-9', zoneId: 'zone.foundry', ratio: 1.1 },
    );

    const insert = calls.find((c) => c.sql.includes('INSERT INTO tasks'));
    expect(String(insert!.values?.[4])).toContain('"grantsExhausted":true');
  });
});
