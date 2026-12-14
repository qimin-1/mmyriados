/**
 * `三视野` reads every scope in one request; the route's no-scope branch depends on
 * this method returning mapped records (and on the SQL doing the ordering).
 */
import { describe, expect, it } from 'vitest';
import type { PgQueryable } from '../fsm/state-machine.js';
import { StrategicHorizonService } from './horizons.js';

function fakeClient(rows: unknown[]) {
  const calls: Array<{ sql: string; params: unknown[] }> = [];
  const client = {
    async query(sql: string, params: unknown[] = []) {
      calls.push({ sql, params });
      return { rows, rowCount: rows.length };
    },
  };
  return { client: client as unknown as PgQueryable, calls };
}

function row(over: Record<string, unknown> = {}) {
  return {
    horizon_id: '11111111-1111-1111-1111-111111111111',
    scope_type: 'GLOBAL_TOWN',
    scope_id: 'town',
    owner_agent_id: 'mayor',
    h1_current_json: { success: 'expand foundry' },
    h2_next_ready_json: {},
    h3_long_term_json: {},
    last_scout_brief: 'brief',
    roll_count: 98,
    updated_at: new Date('2026-12-14T00:00:00Z'),
    ...over,
  };
}

describe('StrategicHorizonService.listHorizons', () => {
  it('reads the table newest first and maps the rows', async () => {
    const { client, calls } = fakeClient([
      row(),
      row({
        horizon_id: '22222222-2222-2222-2222-222222222222',
        scope_type: 'ZONE',
        scope_id: 'z-foundry',
      }),
    ]);
    const out = await new StrategicHorizonService().listHorizons(client);
    expect(out).toHaveLength(2);
    expect(out[0]).toMatchObject({
      horizonId: '11111111-1111-1111-1111-111111111111',
      scopeType: 'GLOBAL_TOWN',
      scopeId: 'town',
      rollCount: 98,
    });
    expect(out[1]?.scopeId).toBe('z-foundry');
    expect(calls[0]?.sql).toContain('ORDER BY updated_at DESC');
    expect(calls[0]?.params).toEqual([200]);
  });

  it('clamps the limit into [1, 1000]', async () => {
    const { client, calls } = fakeClient([]);
    const svc = new StrategicHorizonService();
    await svc.listHorizons(client, 0);
    expect(calls[0]?.params).toEqual([1]);
    await svc.listHorizons(client, 10_000);
    expect(calls[1]?.params).toEqual([1000]);
  });
});
