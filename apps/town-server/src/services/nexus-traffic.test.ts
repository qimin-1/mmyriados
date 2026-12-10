/**
 * P1-14: the causal graph learns from observed traffic, and every factory role
 * carries the same working discipline.
 *
 * `recordObservedTrafficEdge` and `findCommonCauses` were implemented in the graph
 * package and called from nowhere in the server, so the town's causal map only ever
 * held the edges the seed declared: a static picture of a moving town.
 *
 * The prompts were each about 120 characters and said nothing about the depot hand-off
 * contract, the two-option escalation boundary, or what to do when a tool keeps
 * failing — the three rules that decide whether a multi-agent run converges.
 */
import { describe, expect, it, vi } from 'vitest';
import { locateCommonCause, observeDepotHandoff, observeDispatch } from './nexus-traffic.js';
import { SHARED_ROLE_DISCIPLINE } from '@ai-town/municipal-zones';

function poolWithZone(zone: string | null) {
  return {
    query: vi.fn(async () => ({ rows: zone ? [{ current_zone_id: zone }] : [], rowCount: zone ? 1 : 0 })),
  } as never;
}

function recorder() {
  const edges: Array<Record<string, unknown>> = [];
  const visual: string[] = [];
  return {
    edges,
    visual,
    nexus: {
      recordObservedTrafficEdge: async (_client: unknown, input: Record<string, unknown>) => {
        edges.push(input);
        return {};
      },
      findCommonCauses: async () => ({
        failingNodeIds: [],
        commonCauses: [
          { node: { node_id: 'zone:zone.depot' }, totalDistance: 2, maxDistance: 1 },
        ],
      }),
    },
    wsHub: {
      publishVisual: (kind: string) => {
        visual.push(kind);
      },
    },
  };
}

describe('P1-14 observed traffic', () => {
  it('records a dispatch as an edge from the agent zone to the target', async () => {
    const r = recorder();
    await observeDispatch(
      { pool: poolWithZone('zone.foundry'), nexus: r.nexus, wsHub: r.wsHub },
      { agentId: 'foundry-architect', toZoneId: 'zone.library', taskId: 'task-1' },
    );

    expect(r.edges).toHaveLength(1);
    expect(r.edges[0]!['upstreamNodeId']).toBe('zone:zone.foundry');
    expect(r.edges[0]!['downstreamNodeId']).toBe('zone:zone.library');
    expect(r.visual).toContain('NEXUS_TRAFFIC_OBSERVED');
  });

  it('skips a self-edge, which carries no information', async () => {
    const r = recorder();
    await observeDispatch(
      { pool: poolWithZone('zone.foundry'), nexus: r.nexus, wsHub: r.wsHub },
      { agentId: 'foundry-architect', toZoneId: 'zone.foundry' },
    );
    expect(r.edges).toHaveLength(0);
  });

  it('skips when the agent has no zone', async () => {
    const r = recorder();
    await observeDispatch(
      { pool: poolWithZone(null), nexus: r.nexus, wsHub: r.wsHub },
      { agentId: 'ghost', toZoneId: 'zone.library' },
    );
    expect(r.edges).toHaveLength(0);
  });

  it('a graph write failure is swallowed: it must not fail the dispatch', async () => {
    const r = recorder();
    r.nexus.recordObservedTrafficEdge = async () => {
      throw new Error('graph busy');
    };
    await expect(
      observeDispatch(
        { pool: poolWithZone('zone.a'), nexus: r.nexus, wsHub: r.wsHub },
        { agentId: 'x', toZoneId: 'zone.b' },
      ),
    ).resolves.toBeUndefined();
  });

  it('records a depot hand-off as a different relation', async () => {
    const r = recorder();
    await observeDepotHandoff(
      { pool: poolWithZone(null), nexus: r.nexus, wsHub: r.wsHub },
      { producerZoneId: 'zone.foundry', consumerZoneId: 'zone.depot' },
    );
    expect(r.edges[0]!['relationType']).toBe('OBSERVED_DEPOT_FLOW');
  });

  it('names the shared upstream of the failing zones', async () => {
    const r = recorder();
    const report = await locateCommonCause(
      { pool: poolWithZone(null), nexus: r.nexus, wsHub: r.wsHub },
      ['zone.a', 'zone.b'],
    );
    expect(report.failingZones).toEqual(['zone.a', 'zone.b']);
    expect(report.commonCauses).toEqual(['zone.depot']);
    expect(report.matches[0]).toMatchObject({ zoneId: 'zone.depot', totalDistance: 2 });
  });

  it('needs at least one failing zone to ask the question', async () => {
    const r = recorder();
    const report = await locateCommonCause(
      { pool: poolWithZone(null), nexus: r.nexus, wsHub: r.wsHub },
      [],
    );
    expect(report.commonCauses).toEqual([]);
  });
});

describe('P1-14 shared role discipline', () => {
  it('names the depot hand-off contract, the two-option boundary and the换招 rule', () => {
    expect(SHARED_ROLE_DISCIPLINE).toContain('depot://');
    expect(SHARED_ROLE_DISCIPLINE).toContain('2 个方案');
    expect(SHARED_ROLE_DISCIPLINE).toContain('严禁复读同一调用');
  });

  it('forbids claiming work that did not run', () => {
    expect(SHARED_ROLE_DISCIPLINE).toContain('没跑过的工具不得写');
  });

  it('keeps write boundaries explicit', () => {
    expect(SHARED_ROLE_DISCIPLINE).toContain('系统目录、密钥、他人任务一律不碰');
  });
});
