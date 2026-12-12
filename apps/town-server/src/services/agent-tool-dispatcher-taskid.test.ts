/**
 * Patrols have no task. The dispatcher used to fill that hole with `taskId: ''`,
 * which reached UUID columns as an invalid id (`task_checkpoints.task_id`,
 * `tasks.parent_task_id`) and failed every core-memory or dispatch tool a wake
 * tried. These tests pin the replacement contract.
 */
import { describe, expect, it, vi } from 'vitest';

import { AgentToolDispatcher } from './agent-tool-dispatcher.js';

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
      toolName: 'core_memory_append',
      args: { blockLabel: 'x', text: 'y' },
      agent: patrolAgent,
    });

    expect(result.productive).toBe(false);
    expect(result.content).toContain('requires an active task');
    // Nothing reached the pool: the old form inserted task_id = '' and Postgres
    // rejected it with "invalid input syntax for type uuid".
    expect(queries).toHaveLength(0);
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
});
