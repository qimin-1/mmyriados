/**
 * Gap 6 — a worker's debugging chatter was becoming town memory.
 *
 * Live distribution before the fix: `agent:worker-1` 67 rows, `mem:mayor:global` 0,
 * `mem:mgr:zone.foundry` 3. One call site ran the fact extractor for every role, so the
 * roles whose decisions span zones contributed nothing while a single worker's per-step
 * narration became durable facts.
 *
 * These tests pin the split and the idempotency of the worker note, which is the other
 * half of the same measurement: 67 rows for one agent is what repeated near-identical
 * inserts look like.
 */
import { describe, expect, it, vi } from 'vitest';

import { recordWorkerNote } from './memory-routing-store.js';
import { describeMemoryRouting, shouldExtractFacts, workerNoteFrom } from './memory-routing.js';

describe('which roles write town facts', () => {
  it('lets the mayor, ministry directors and zone managers write facts', () => {
    for (const role of ['MAYOR', 'MINISTRY_DIRECTOR', 'ZONE_MANAGER'] as const) {
      expect(shouldExtractFacts(role), role).toBe(true);
      expect(describeMemoryRouting({ role, agentId: 'a', zoneId: 'z' }), role).toBe('town-facts');
    }
  });

  it('stops a worker from writing facts', () => {
    // The measured defect: 67 rows under `agent:worker-1` and nothing under `mem:mayor`.
    for (const role of ['WORKER_NPC', 'SENTINEL', 'CURATOR', 'AUDITOR_MECHANIC', 'SKILL_HUNTER', 'NEXUS_CONDUCTOR'] as const) {
      expect(shouldExtractFacts(role), role).toBe(false);
      expect(describeMemoryRouting({ role, agentId: 'a', zoneId: 'z' }), role).toBe(
        'worker-notes',
      );
    }
  });
});

describe('the worker note', () => {
  it('keeps the technique and drops the narration', () => {
    const note = workerNoteFrom('修复登录', '读完 auth-hook 后把前缀匹配换成 realpath 比较，测试全绿。');
    expect(note).toContain('task: 修复登录');
    expect(note).toContain('approach:');
    expect(note).toContain('realpath');
  });

  it('bounds both halves so one task cannot dominate the notebook', () => {
    const note = workerNoteFrom('t'.repeat(400), 'x'.repeat(5000));
    expect(note.length).toBeLessThan(120 + 600 + 40);
  });
});

describe('writing the note', () => {
  /** A pool that reports whether a row already exists for the task. */
  function poolWith(existing: { memory_id: string } | null) {
    const calls: Array<{ sql: string; params: unknown[] }> = [];
    const pool = {
      query: vi.fn(async (sql: string, params: unknown[] = []) => {
        calls.push({ sql: sql.replace(/\s+/g, ' ').trim(), params });
        if (/SELECT memory_id FROM memories/.test(sql)) {
          return { rows: existing === null ? [] : [existing], rowCount: existing === null ? 0 : 1 };
        }
        return { rows: [], rowCount: 1 };
      }),
    };
    return { pool: pool as never, calls };
  }

  it('inserts once for a task that has no note yet', async () => {
    const { pool, calls } = poolWith(null);
    await recordWorkerNote(pool, 'agent:worker-1', 'task: x\napproach: y', 'task-1', 'worker-1');

    const insert = calls.find((c) => c.sql.startsWith('INSERT INTO memories'));
    expect(insert).toBeDefined();
    expect(insert!.params[0]).toBe('agent:worker-1');
    // A category the schema actually carries, not an invented one.
    expect(insert!.sql).toContain("'task_summary'");
  });

  it('updates instead of inserting a second copy for the same task', async () => {
    const { pool, calls } = poolWith({ memory_id: 'm-1' });
    await recordWorkerNote(pool, 'agent:worker-1', 'task: x\napproach: y', 'task-1', 'worker-1');

    expect(calls.some((c) => c.sql.startsWith('INSERT INTO memories'))).toBe(false);
    const update = calls.find((c) => c.sql.startsWith('UPDATE memories'));
    expect(update).toBeDefined();
    expect(update!.params[0]).toBe('m-1');
  });

  it('scopes the lookup to the namespace, so two agents keep separate notebooks', async () => {
    const { pool, calls } = poolWith(null);
    await recordWorkerNote(pool, 'agent:worker-2', 'n', 'task-1', 'worker-2');
    const lookup = calls[0]!;
    expect(lookup.params[0]).toBe('agent:worker-2');
    expect(lookup.params[1]).toBe('task-1');
    expect(lookup.sql).toContain("metadata_json->>'taskId'");
  });
});
