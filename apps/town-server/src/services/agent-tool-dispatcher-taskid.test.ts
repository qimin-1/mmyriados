/**
 * Patrols have no task. The dispatcher used to fill that hole with `taskId: ''`,
 * which reached UUID columns as an invalid id (`task_checkpoints.task_id`,
 * `tasks.parent_task_id`) and failed every core-memory or dispatch tool a wake
 * tried. These tests pin the replacement contract.
 */
import { describe, expect, it, vi } from 'vitest';

import { AgentToolDispatcher } from './agent-tool-dispatcher.js';
import { createAgentSchedule } from './dispatcher-self-service.js';

function harness() {
  const queries: Array<{ sql: string; params: unknown[] }> = [];
  const deps = {
    pool: {
      query: vi.fn(async (sql: string, params: unknown[]) => {
        queries.push({ sql, params });
        return { rows: [{ task_id: 'child-1' }] };
      }),
    },
    scrubber: { scrub: (value: string) => value },
    dataDir: '/tmp/ai-town',
    workspaceRoot: '/tmp/ai-town/ws',
    gateway: {
      guardToolOutput: async () => ({ truncated: false, content: '', totalBytes: 0 }),
    },
  } as never;
  return { dispatcher: new AgentToolDispatcher(deps), queries };
}

const patrolAgent = { agentId: 'mayor', role: 'MAYOR' as never, zoneId: 'zone.citadel' };

describe('a tool call without a task', () => {
  it('refuses task-bound tools instead of writing an empty uuid', async () => {
    const { dispatcher, queries } = harness();

    const result = await dispatcher.execute({
      toolName: 'save_depot_artifact',
      args: { fileName: 'x.txt', contentBase64: 'eQ==' },
      agent: patrolAgent,
    });

    expect(result.productive).toBe(false);
    expect(result.content).toContain('requires an active task');
    // Nothing reached the pool: the old form inserted task_id = '' and Postgres
    // rejected it with "invalid input syntax for type uuid".
    expect(queries).toHaveLength(0);
  });

  it('writes core memory directly for a patrol because there is no task to settle', async () => {
    const { dispatcher, queries } = harness();

    const append = await dispatcher.execute({
      toolName: 'core_memory_append',
      args: { blockLabel: 'notes', text: 'patrol lesson' },
      agent: patrolAgent,
    });
    const replace = await dispatcher.execute({
      toolName: 'core_memory_replace',
      args: { blockLabel: 'notes', content: 'replaced lesson' },
      agent: patrolAgent,
    });

    expect(append.productive).toBe(true);
    expect(append.content).toContain('appended to core memory block');
    expect(replace.productive).toBe(true);
    expect(replace.content).toContain('replaced core memory block');
    const writes = queries.filter((q) => q.sql.includes('INSERT INTO agent_core_memory_blocks'));
    expect(writes).toHaveLength(2);
    expect(writes[0]!.params).toEqual(['mayor', 'notes', 'patrol lesson']);
    expect(writes[1]!.params).toEqual(['mayor', 'notes', 'replaced lesson']);
    expect(queries.some((q) => q.sql.includes('task_checkpoints'))).toBe(false);
  });

  it('keeps task-scoped core memory staged until settlement', async () => {
    const { dispatcher, queries } = harness();

    const result = await dispatcher.execute({
      toolName: 'core_memory_append',
      args: { blockLabel: 'notes', text: 'task lesson' },
      agent: { ...patrolAgent, taskId: '11111111-1111-4111-8111-111111111111' },
    });

    expect(result.productive).toBe(true);
    expect(result.content).toContain('lands when this task settles');
    expect(queries.some((q) => q.sql.includes('pending_core_mem_ops'))).toBe(true);
    expect(queries.some((q) => q.sql.includes('INSERT INTO agent_core_memory_blocks'))).toBe(false);
  });

  it('dispatches a child task with a null parent, not parent_task_id = ""', async () => {
    const { dispatcher, queries } = harness();

    const result = await dispatcher.execute({
      toolName: 'dispatch_task',
      args: { title: 'sweep the square', targetZoneId: 'zone.citadel' },
      agent: patrolAgent,
    });

    expect(result.productive).toBe(true);
    const insert = queries.find((q) => q.sql.includes('INSERT INTO tasks'));
    expect(insert).toBeDefined();
    // insertTask parameters: title, zone, agent, priority, spec, parentTaskId.
    expect(insert!.params[5]).toBeNull();
  });

  it('keeps the parent id when the caller really is a task', async () => {
    const { dispatcher, queries } = harness();

    await dispatcher.execute({
      toolName: 'dispatch_task',
      args: { title: 'follow-up', targetZoneId: 'zone.citadel' },
      agent: { ...patrolAgent, taskId: '11111111-1111-4111-8111-111111111111' },
    });

    const insert = queries.find((q) => q.sql.includes('INSERT INTO tasks'));
    expect(insert!.params[5]).toBe('11111111-1111-4111-8111-111111111111');
  });

  it('accepts CRON_RECURRING (the old tool-schema spelling) as CRON_REPEAT', async () => {
    const inserts: Array<{ sql: string; params: unknown[] }> = [];
    const pool = {
      query: async (sql: string, params: unknown[] = []) => {
        if (sql.includes('COUNT(*)::int AS count')) return { rows: [{ count: 0 }] };
        if (sql.includes('INSERT INTO agent_schedules')) {
          inserts.push({ sql, params });
          return { rows: [{ schedule_id: 'sched-1' }] };
        }
        return { rows: [] };
      },
    } as never;

    const result = await createAgentSchedule(
      { pool, scrubber: { scrub: (value) => value }, getOwnerTimezone: async () => 'Asia/Shanghai' },
      { triggerMode: 'CRON_RECURRING', cronExpr: '0 8 * * *', wakeReason: 'daily patrol' },
      { agentId: 'mayor' },
    );

    expect(result.productive).toBe(true);
    expect(result.content).toContain('sched-1');
    expect(inserts).toHaveLength(1);
    expect(inserts[0]!.params[4]).toBe('CRON_REPEAT');
  });
});
