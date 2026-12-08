/**
 * Memory namespace and deferred core-memory flush, both fixed against spec §3.1/§3.3.
 *
 * Two rules are checked here, and both are easy to break silently:
 *   * a management role's private brain is keyed by role and zone, not by agent
 *     id, so it survives a manager being replaced;
 *   * a core-memory edit made mid-task is staged, not applied, and a batch flush
 *     costs only the op that failed.
 */
import { describe, expect, it, vi } from 'vitest';

import { memoryNamespaceFor } from './task-executor-support.js';
import { CoreMemoryService } from '@ai-town/memory-engine';

describe('memoryNamespaceFor (spec §3.1)', () => {
  it('gives the mayor one global private brain regardless of agent id', () => {
    expect(memoryNamespaceFor('mayor', 'MAYOR', 'zone.citadel')).toBe('mem:mayor:global');
    expect(memoryNamespaceFor('mayor-v2', 'MAYOR', 'zone.foundry')).toBe('mem:mayor:global');
  });

  it('shares one namespace per zone across its management roles', () => {
    expect(memoryNamespaceFor('mgr-a', 'ZONE_MANAGER', 'zone.library')).toBe('mem:mgr:zone.library');
    expect(memoryNamespaceFor('dir-b', 'MINISTRY_DIRECTOR', 'zone.library')).toBe(
      'mem:mgr:zone.library',
    );
  });

  it('isolates zones from each other', () => {
    const library = memoryNamespaceFor('mgr', 'ZONE_MANAGER', 'zone.library');
    const foundry = memoryNamespaceFor('mgr', 'ZONE_MANAGER', 'zone.foundry');
    expect(library).not.toBe(foundry);
  });

  it('keeps field workers on a per-agent namespace', () => {
    expect(memoryNamespaceFor('worker-7', 'WORKER_NPC', 'zone.foundry')).toBe('agent:worker-7');
    expect(memoryNamespaceFor('worker-8', 'WORKER_NPC', 'zone.foundry')).toBe('agent:worker-8');
  });

  it('falls back to the agent id when a management role has no zone', () => {
    // A manager with no zone cannot share a zone brain; the agent id keeps its
    // facts separate rather than merging them into every other zoneless manager.
    expect(memoryNamespaceFor('mgr-x', 'ZONE_MANAGER', '')).toBe('agent:mgr-x');
  });
});

/** A pool whose query answers are scripted per statement shape. */
function makePool(handlers: Array<(sql: string, params?: unknown[]) => unknown>) {
  const calls: Array<{ sql: string; params?: unknown[] }> = [];
  const query = vi.fn(async (sql: string, params?: unknown[]) => {
    calls.push({ sql, params });
    for (const handler of handlers) {
      const result = handler(sql, params);
      if (result !== undefined) return result;
    }
    return { rows: [], rowCount: 0 };
  });
  // A flush applies each op inside its own transaction, so the fake client has
  // to answer queries too — and expose `release`, which the finally calls.
  const connect = vi.fn(async () => ({ query, release: vi.fn() }));
  return { pool: { query, connect } as never, calls };
}

describe('deferred core memory staging (spec §3.3 rule 2)', () => {
  it('writes the op into task_checkpoints instead of the block table', async () => {
    const { pool, calls } = makePool([]);
    const service = new CoreMemoryService(pool as never);

    await service.stagePendingOp('task-1', { op: 'APPEND', blockLabel: 'active_focus', textToAppend: 'x' });

    expect(calls).toHaveLength(1);
    expect(calls[0]!.sql).toContain('task_checkpoints');
    expect(calls[0]!.sql).not.toContain('agent_core_memory_blocks');
  });
});

describe('flushPendingOps (spec §3.3 rule 2)', () => {
  it('applies each staged op and drops only the one that fails', async () => {
    const staged = [
      { op: 'APPEND', blockLabel: 'active_focus', textToAppend: 'fine', stagedAt: 'now' },
      { op: 'REPLACE', blockLabel: 'owner_preferences', oldText: 'gone', newText: 'x', stagedAt: 'now' },
    ];

    // The claim statement returns the ops and clears them in one round trip.
    const { pool } = makePool([
      (sql) =>
        sql.includes('WITH before') ? { rows: [{ pending_core_mem_ops: staged }], rowCount: 1 } : undefined,
      (sql, params) => {
        if (!sql.includes('agent_core_memory_blocks')) return undefined;
        const label = String(params?.[1] ?? '');
        if (label === 'owner_preferences') {
          throw new Error('oldText not found in core memory block "owner_preferences"');
        }
        return { rows: [{ block_content: 'fine', max_tokens: 1500 }], rowCount: 1 };
      },
    ]);
    const service = new CoreMemoryService(pool as never);

    const result = await service.flushPendingOps('task-1', 'mayor');

    // The append landed; the stale replace is reported rather than failing all.
    expect(result.flushedCount).toBe(1);
    expect(result.failed).toHaveLength(1);
    expect(result.failed[0]).toContain('owner_preferences');
  });

  it('is a no-op when nothing was staged', async () => {
    const { pool } = makePool([
      (sql) => (sql.includes('WITH before') ? { rows: [], rowCount: 0 } : undefined),
    ]);
    const service = new CoreMemoryService(pool as never);

    const result = await service.flushPendingOps('task-empty', 'mayor');
    expect(result).toEqual({ flushedCount: 0, blocks: [], failed: [] });
  });
});
