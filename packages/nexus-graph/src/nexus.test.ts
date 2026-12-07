import { describe, expect, it } from 'vitest';
import {
  computeBlastRadius,
  computeCommonCauses,
  type NexusEdgeRecord,
  type NexusNodeRecord,
} from './graph-algorithms.js';

function makeNode(
  nodeId: string,
  causalDimension: NexusNodeRecord['causalDimension'],
): NexusNodeRecord {
  return {
    nodeId,
    causalDimension,
    nodeType: 'SERVICE',
    displayName: nodeId,
    configPointer: {},
    healthState: 'HEALTHY',
    updatedAt: new Date('2026-06-01T00:00:00Z'),
  };
}

function makeEdge(
  edgeId: string,
  upstreamNodeId: string,
  downstreamNodeId: string,
  relationType: string = 'DEPENDS_ON',
): NexusEdgeRecord {
  return {
    edgeId,
    upstreamNodeId,
    downstreamNodeId,
    relationType,
    bindingMode: 'LIVE_POINTER',
    cascadeSyncRule: {},
    lastTraversedAt: new Date('2026-06-01T00:00:00Z'),
  };
}

describe('NexusGraphService pure graph algorithms', () => {
  it('performs BFS downstream blast radius across 4 dimensions and handles cycles safely', () => {
    const nodes: NexusNodeRecord[] = [
      makeNode('vault:api-key', 'INFRA'),
      makeNode('endpoint:primary-llm', 'INFRA'),
      makeNode('zone.foundry', 'WORKFLOW'),
      makeNode('zone.skill_hub', 'WORKFLOW'),
      makeNode('life:weekly-digest', 'LIFE_EVENT'),
      makeNode('goal:ship-v1', 'GOAL_OUTCOME'),
      makeNode('unrelated:node', 'INFRA'),
    ];

    const edges: NexusEdgeRecord[] = [
      makeEdge('e1', 'vault:api-key', 'endpoint:primary-llm', 'CREDENTIAL_FOR'),
      makeEdge('e2', 'endpoint:primary-llm', 'zone.foundry', 'ROUTES_TO'),
      makeEdge('e3', 'endpoint:primary-llm', 'zone.skill_hub', 'ROUTES_TO'),
      makeEdge('e4', 'zone.foundry', 'goal:ship-v1', 'DELIVERS'),
      makeEdge('e5', 'zone.skill_hub', 'life:weekly-digest', 'FEEDS'),
      makeEdge('e6', 'zone.foundry', 'endpoint:primary-llm', 'TELEMETRY_BACKFLOW'),
    ];

    const blast = computeBlastRadius(nodes, edges, 'vault:api-key');

    expect(blast.rootNode?.nodeId).toBe('vault:api-key');
    expect(blast.impactedNodes.map((n) => n.node.nodeId)).toEqual([
      'endpoint:primary-llm',
      'zone.foundry',
      'zone.skill_hub',
      'goal:ship-v1',
      'life:weekly-digest',
    ]);
    expect(blast.byDimension).toEqual({
      INFRA: 1,
      WORKFLOW: 2,
      LIFE_EVENT: 1,
      GOAL_OUTCOME: 1,
    });
    expect(blast.maxDepthReached).toBe(3);
  });

  it('computes upstream intersection for multi-zone fault common-cause root-causing', () => {
    const nodes: NexusNodeRecord[] = [
      makeNode('root:isp-gateway', 'INFRA'),
      makeNode('mid:proxy-cluster', 'INFRA'),
      makeNode('mid:redis-cache', 'INFRA'),
      makeNode('zone.foundry', 'WORKFLOW'),
      makeNode('zone.archives', 'WORKFLOW'),
      makeNode('zone.perception', 'WORKFLOW'),
    ];

    const edges: NexusEdgeRecord[] = [
      makeEdge('e1', 'root:isp-gateway', 'mid:proxy-cluster'),
      makeEdge('e2', 'mid:proxy-cluster', 'zone.foundry'),
      makeEdge('e3', 'mid:proxy-cluster', 'zone.archives'),
      makeEdge('e4', 'root:isp-gateway', 'mid:redis-cache'),
      makeEdge('e5', 'mid:redis-cache', 'zone.perception'),
    ];

    const twoZoneResult = computeCommonCauses(nodes, edges, ['zone.foundry', 'zone.archives']);
    expect(twoZoneResult.commonCauses.map((c) => c.node.nodeId)).toEqual([
      'mid:proxy-cluster',
      'root:isp-gateway',
    ]);
    expect(twoZoneResult.commonCauses[0]?.totalDistance).toBe(2);

    const threeZoneResult = computeCommonCauses(nodes, edges, [
      'zone.foundry',
      'zone.archives',
      'zone.perception',
    ]);
    expect(threeZoneResult.commonCauses.map((c) => c.node.nodeId)).toEqual(['root:isp-gateway']);
    expect(threeZoneResult.commonCauses[0]?.distancesByTarget).toEqual({
      'zone.foundry': 2,
      'zone.archives': 2,
      'zone.perception': 2,
    });
  });

  it('returns empty commonCauses when failing nodes share no upstream ancestor', () => {
    const nodes: NexusNodeRecord[] = [
      makeNode('a', 'INFRA'),
      makeNode('b', 'INFRA'),
    ];
    const res = computeCommonCauses(nodes, [], ['a', 'b']);
    expect(res.commonCauses).toEqual([]);
  });
});
