/**
 * F17 + F21: the two audit fixes that live in the server.
 *
 * F17 — every approval writer sets a deadline, and the guard refuses past it.
 * F21 — a cascade with no prober reports unverified rather than healthy.
 */
import { describe, expect, it, vi } from 'vitest';

import { APPROVAL_TTL_MINUTES, approvalExpiresAt } from './approval-ttl.js';

describe('F17 approval deadline', () => {
  it('positions the deadline TTL minutes ahead', () => {
    const before = Date.now();
    const at = approvalExpiresAt();
    expect(at).toBeInstanceOf(Date);
    const delta = at!.getTime() - before;
    expect(delta).toBeGreaterThan(APPROVAL_TTL_MINUTES * 60_000 - 5_000);
    expect(delta).toBeLessThanOrEqual(APPROVAL_TTL_MINUTES * 60_000 + 5_000);
  });

  it('keeps "no expiry" available for a long-lived decision item', () => {
    expect(approvalExpiresAt(0)).toBeNull();
    expect(approvalExpiresAt(-1)).toBeNull();
  });

  it('accepts a per-call TTL, so a short-lived permission can be minutes', () => {
    const at = approvalExpiresAt(5);
    expect(at!.getTime()).toBeLessThanOrEqual(Date.now() + 5 * 60_000 + 5_000);
  });
});

describe('F21 a cascade with no prober', () => {
  it('marks the node unverified, never healthy, when the verifier refuses', async () => {
    const { NexusGraphService } = await import('@ai-town/nexus-graph');
    const healthValues: string[] = [];
    const healthStatesWritten = (): string[] => healthValues;
    const client = {
      query: vi.fn(async (sql: string, argv?: unknown[]) => {
        // previewBlastRadius reads the root node and its edges.
        if (sql.includes('FROM nexus_nodes')) {
          return {
            rows: [
              {
                node_id: 'zone.foundry',
                causal_dimension: 'INFRA',
                node_type: 'ZONE',
                display_name: 'Foundry',
                config_pointer_json: {},
                health_state: 'HEALTHY',
                updated_at: new Date(),
              },
            ],
          };
        }
        if (sql.includes('UPDATE nexus_nodes') && sql.includes('health_state')) {
          // `client.query(sql, values)` passes the values as the SECOND argument, so
          // `argv` is already the bind array; `SET health_state = $2` sits at index 1.
          const bound = Array.isArray(argv) ? argv : [];
          healthValues.push(String(bound[1] ?? '').toLowerCase());
          // The service maps the returned row, so the UPDATE must answer with one.
          return {
            rows: [
              {
                node_id: 'zone.foundry',
                causal_dimension: 'INFRA',
                node_type: 'ZONE',
                display_name: 'Foundry',
                config_pointer_json: {},
                health_state: sql.includes('DEGRADED') ? 'DEGRADED' : 'HEALTHY',
                updated_at: new Date(),
              },
            ],
            rowCount: 1,
          };
        }
        if (sql.includes('FROM nexus_edges')) return { rows: [] };
        return { rows: [], rowCount: 1 };
      }),
    };

    const service = new NexusGraphService();
    const result = await service.cascadeSyncAndVerify(
      client as never,
      'zone.foundry',
      {},
      async () => ({ ok: false, detail: 'unverified: no prober' }),
    );

    /*
     * The refusing verifier must produce DEGRADED. The service writes the state as a
     * `$2` parameter, so read it from the recorded values rather than the SQL text —
     * asserting on the text alone would pass even if the value were HEALTHY.
     */
    expect(result.allVerified).toBe(false);
    const states = healthStatesWritten();
    expect(states.length).toBeGreaterThan(0);
    expect(states).not.toContain('healthy');
    expect(states).toContain('degraded');
  });
});
