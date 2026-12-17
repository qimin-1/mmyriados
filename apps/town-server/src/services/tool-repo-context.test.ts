import { describe, expect, it } from 'vitest';
import { readTownContext } from './tool-repo-context.js';

describe('readTownContext', () => {
  it('includes queue depth, active work, quota parks and recent schedule runs', async () => {
    const pool = {
      query: async (sql: string) => {
        if (sql.includes('FROM zones z')) {
          return { rows: [{ zone_id: 'zone.a', runtime_status: 'ONLINE', active_action_leases: 1, waiting_agents: 2 }] };
        }
        if (sql.includes('SELECT agent_id, lifecycle_state')) {
          return { rows: [{ agent_id: 'mayor', lifecycle_state: 'SUSPENDED_QUOTA', active_task_id: 't1' }] };
        }
        if (sql.includes('FROM approval_requests')) return { rows: [{ cnt: '3' }] };
        if (sql.includes('GROUP BY status')) return { rows: [{ status: 'QUEUED', count: 4 }] };
        if (sql.includes('NOT IN')) return { rows: [{ task_id: 't1', status: 'SUSPENDED_QUOTA' }] };
        if (sql.includes("lifecycle_state = 'SUSPENDED_QUOTA'")) {
          return { rows: [{ agent_id: 'mayor', active_task_id: 't1', task_status: 'SUSPENDED_QUOTA' }] };
        }
        if (sql.includes('FROM agent_schedules')) return { rows: [{ total: 10, enabled: 6 }] };
        if (sql.includes('FROM schedule_runs')) return { rows: [{ schedule_id: 's1', status: 'COMPLETED' }] };
        return { rows: [] };
      },
    } as never;

    const ctx = await readTownContext(pool);
    expect(ctx.pendingApprovals).toBe(3);
    expect(ctx.zones[0]).toMatchObject({ active_action_leases: 1, waiting_agents: 2 });
    expect(ctx.agents[0]).toMatchObject({ active_task_id: 't1' });
    expect(ctx.tasksByStatus[0]).toMatchObject({ status: 'QUEUED', count: 4 });
    expect(ctx.quotaSuspensions[0]).toMatchObject({ agent_id: 'mayor', task_status: 'SUSPENDED_QUOTA' });
    expect(ctx.enabledSchedules).toBe(6);
    expect(ctx.recentScheduleRuns).toHaveLength(1);
  });

  it('degrades to empty sections when an auxiliary query fails', async () => {
    const pool = {
      query: async (sql: string) => {
        if (sql.includes('FROM zones z')) throw new Error('no table');
        if (sql.includes('FROM approval_requests')) return { rows: [{ cnt: '0' }] };
        return { rows: [] };
      },
    } as never;
    const ctx = await readTownContext(pool);
    expect(ctx.zones).toEqual([]);
    expect(ctx.pendingApprovals).toBe(0);
  });
});
