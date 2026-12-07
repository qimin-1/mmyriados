/**
 * Tests for chain #4 (model disable un-binds agents) and the cascade's inputs.
 *
 * The pool is faked at the query level: these assertions are about *which*
 * statements run and what is broadcast, not about SQL dialect details.
 */
import { describe, expect, it, vi } from 'vitest';

import { clearModelBindings, listModelBindings } from './model-fallback.js';

interface Recorded {
  readonly sql: string;
  readonly params: unknown[];
}

function fakePool(rows: unknown[]) {
  const recorded: Recorded[] = [];
  return {
    recorded,
    pool: {
      query: vi.fn(async (sql: string, params?: unknown[]) => {
        recorded.push({ sql, params: params ?? [] });
        return { rows, rowCount: rows.length };
      }),
    } as never,
  };
}

describe('listModelBindings', () => {
  it('reads agents bound to one model with their routing tags', async () => {
    const { pool, recorded } = fakePool([
      { agent_id: 'a1', routing_tag: 'tier:workhorse' },
      { agent_id: 'a2', routing_tag: 'tier:heavy' },
    ]);

    const bindings = await listModelBindings(pool, 'm1');
    expect(bindings).toEqual([
      { agentId: 'a1', routingTag: 'tier:workhorse' },
      { agentId: 'a2', routingTag: 'tier:heavy' },
    ]);
    expect(recorded[0]!.sql).toContain('preferred_model_id = $1');
    expect(recorded[0]!.params).toEqual(['m1']);
  });
});

describe('clearModelBindings', () => {
  it('clears the bindings and broadcasts the fallback with tags', async () => {
    const { pool, recorded } = fakePool([
      { agent_id: 'a1', routing_tag: 'tier:workhorse' },
      { agent_id: 'a2', routing_tag: 'tier:workhorse' },
      { agent_id: 'a3', routing_tag: 'tier:heavy' },
    ]);
    const alerts: Array<{ kind: string; frame: Record<string, unknown> }> = [];
    const hub = {
      publishAlert: (kind: string, frame: Record<string, unknown>) => {
        alerts.push({ kind, frame });
      },
    };

    const outcome = await clearModelBindings(pool, hub, 'm-dead', 'MODEL_DISABLED');

    const update = recorded.find((entry) => entry.sql.includes('UPDATE agents'));
    expect(update).toBeDefined();
    expect(update!.sql).toContain('preferred_model_id = NULL');
    expect(update!.params).toEqual(['m-dead']);

    expect(outcome.clearedBindings).toHaveLength(3);
    expect(outcome.fallbackTags).toEqual(['tier:workhorse', 'tier:heavy']);

    expect(alerts).toHaveLength(1);
    expect(alerts[0]!.kind).toBe('MODEL_FALLBACK_WARNING');
    expect(alerts[0]!.frame['affectedAgents']).toEqual(['a1', 'a2', 'a3']);
    expect(alerts[0]!.frame['fallbackTags']).toEqual(['tier:workhorse', 'tier:heavy']);
    expect(String(alerts[0]!.frame['message'])).toContain('tier:workhorse');
  });

  it('does nothing and stays quiet when no agent is bound', async () => {
    const { pool, recorded } = fakePool([]);
    const publishAlert = vi.fn();

    const outcome = await clearModelBindings(pool, { publishAlert }, 'm-unused', 'MODEL_DELETED');

    expect(outcome.clearedBindings).toEqual([]);
    expect(outcome.fallbackTags).toEqual([]);
    expect(recorded.some((entry) => entry.sql.includes('UPDATE agents'))).toBe(false);
    expect(publishAlert).not.toHaveBeenCalled();
  });

  it('names the delete case differently from the disable case', async () => {
    const { pool } = fakePool([{ agent_id: 'a1', routing_tag: 'tier:workhorse' }]);
    const alerts: Array<Record<string, unknown>> = [];
    const hub = { publishAlert: (_kind: string, frame: Record<string, unknown>) => alerts.push(frame) };

    await clearModelBindings(pool, hub, 'm-gone', 'MODEL_DELETED');
    expect(alerts[0]!['reason']).toBe('MODEL_DELETED');
    expect(String(alerts[0]!['message'])).toContain('删除');
  });
});
