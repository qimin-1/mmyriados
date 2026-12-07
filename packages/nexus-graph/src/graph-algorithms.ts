import type { CausalDimension } from '@ai-town/shared-types';

export type NexusHealthState = 'HEALTHY' | 'DEGRADED' | 'UNHEALTHY' | 'VERIFYING';
export type NexusBindingMode = 'LIVE_POINTER' | 'OBSERVED_TRAFFIC';

export interface NexusNodeRecord {
  readonly nodeId: string;
  readonly causalDimension: CausalDimension;
  readonly nodeType: string;
  readonly displayName: string;
  readonly configPointer: Record<string, unknown>;
  readonly healthState: string;
  readonly updatedAt: Date;
}

export interface NexusEdgeRecord {
  readonly edgeId: string;
  readonly upstreamNodeId: string;
  readonly downstreamNodeId: string;
  readonly relationType: string;
  readonly bindingMode: NexusBindingMode;
  readonly cascadeSyncRule: Record<string, unknown>;
  readonly lastTraversedAt: Date;
}

export interface BlastRadiusImpactNode {
  readonly node: NexusNodeRecord;
  readonly depth: number;
  readonly viaEdgeId: string;
  readonly path: readonly string[];
}

export interface BlastRadiusPreview {
  readonly rootNodeId: string;
  readonly rootNode: NexusNodeRecord | null;
  readonly impactedNodes: readonly BlastRadiusImpactNode[];
  readonly impactedEdges: readonly NexusEdgeRecord[];
  readonly byDimension: Readonly<Record<CausalDimension, number>>;
  readonly maxDepthReached: number;
}

export interface CommonCauseMatch {
  readonly node: NexusNodeRecord;
  readonly totalDistance: number;
  readonly maxDistance: number;
  readonly distancesByTarget: Readonly<Record<string, number>>;
}

export interface CommonCausesResult {
  readonly failingNodeIds: readonly string[];
  readonly commonCauses: readonly CommonCauseMatch[];
}

/**
 * Pure downstream BFS blast-radius traversal across all 4 causal dimensions.
 */
export function computeBlastRadius(
  nodes: readonly NexusNodeRecord[],
  edges: readonly NexusEdgeRecord[],
  rootNodeId: string,
  maxDepth: number = 16,
): BlastRadiusPreview {
  const nodeMap = new Map<string, NexusNodeRecord>(nodes.map((n) => [n.nodeId, n]));
  const outgoing = new Map<string, NexusEdgeRecord[]>();
  for (const edge of edges) {
    const list = outgoing.get(edge.upstreamNodeId);
    if (list) {
      list.push(edge);
    } else {
      outgoing.set(edge.upstreamNodeId, [edge]);
    }
  }

  const rootNode = nodeMap.get(rootNodeId) ?? null;
  const visited = new Set<string>([rootNodeId]);
  const queue: Array<{ nodeId: string; depth: number; path: string[] }> = [
    { nodeId: rootNodeId, depth: 0, path: [rootNodeId] },
  ];
  const impactedNodes: BlastRadiusImpactNode[] = [];
  const impactedEdges: NexusEdgeRecord[] = [];
  const seenEdgeIds = new Set<string>();
  const byDimension: Record<CausalDimension, number> = {
    INFRA: 0,
    WORKFLOW: 0,
    LIFE_EVENT: 0,
    GOAL_OUTCOME: 0,
  };
  let maxDepthReached = 0;

  while (queue.length > 0) {
    const current = queue.shift()!;
    if (current.depth >= maxDepth) {
      continue;
    }

    const outEdges = outgoing.get(current.nodeId) ?? [];
    for (const edge of outEdges) {
      if (!seenEdgeIds.has(edge.edgeId)) {
        seenEdgeIds.add(edge.edgeId);
        impactedEdges.push(edge);
      }

      const targetId = edge.downstreamNodeId;
      if (visited.has(targetId)) {
        continue;
      }
      visited.add(targetId);

      const nextDepth = current.depth + 1;
      const nextPath = [...current.path, targetId];
      if (nextDepth > maxDepthReached) {
        maxDepthReached = nextDepth;
      }

      const targetNode = nodeMap.get(targetId);
      if (targetNode) {
        impactedNodes.push({
          node: targetNode,
          depth: nextDepth,
          viaEdgeId: edge.edgeId,
          path: nextPath,
        });
        byDimension[targetNode.causalDimension] += 1;
      }

      queue.push({ nodeId: targetId, depth: nextDepth, path: nextPath });
    }
  }

  return {
    rootNodeId,
    rootNode,
    impactedNodes,
    impactedEdges,
    byDimension,
    maxDepthReached,
  };
}

/**
 * Pure upstream intersection across multiple failing nodes to locate shared root causes.
 */
export function computeCommonCauses(
  nodes: readonly NexusNodeRecord[],
  edges: readonly NexusEdgeRecord[],
  failingNodeIds: readonly string[],
): CommonCausesResult {
  if (failingNodeIds.length === 0) {
    return { failingNodeIds: [], commonCauses: [] };
  }

  const nodeMap = new Map<string, NexusNodeRecord>(nodes.map((n) => [n.nodeId, n]));
  const incoming = new Map<string, NexusEdgeRecord[]>();
  for (const edge of edges) {
    const list = incoming.get(edge.downstreamNodeId);
    if (list) {
      list.push(edge);
    } else {
      incoming.set(edge.downstreamNodeId, [edge]);
    }
  }

  const ancestorMaps: Array<Map<string, number>> = failingNodeIds.map((targetId) => {
    const dist = new Map<string, number>([[targetId, 0]]);
    const queue: Array<{ nodeId: string; depth: number }> = [{ nodeId: targetId, depth: 0 }];

    while (queue.length > 0) {
      const current = queue.shift()!;
      const inEdges = incoming.get(current.nodeId) ?? [];
      for (const edge of inEdges) {
        const upId = edge.upstreamNodeId;
        if (!dist.has(upId)) {
          const nextDepth = current.depth + 1;
          dist.set(upId, nextDepth);
          queue.push({ nodeId: upId, depth: nextDepth });
        }
      }
    }
    return dist;
  });

  const firstMap = ancestorMaps[0]!;
  const matches: CommonCauseMatch[] = [];

  for (const candidateId of firstMap.keys()) {
    const distancesByTarget: Record<string, number> = {};
    let totalDistance = 0;
    let maxDistance = 0;
    let presentInAll = true;

    for (let i = 0; i < failingNodeIds.length; i++) {
      const failingId = failingNodeIds[i]!;
      const d = ancestorMaps[i]!.get(candidateId);
      if (d === undefined) {
        presentInAll = false;
        break;
      }
      distancesByTarget[failingId] = d;
      totalDistance += d;
      if (d > maxDistance) {
        maxDistance = d;
      }
    }

    if (!presentInAll) {
      continue;
    }

    const node = nodeMap.get(candidateId);
    if (!node) {
      continue;
    }

    matches.push({
      node,
      totalDistance,
      maxDistance,
      distancesByTarget,
    });
  }

  matches.sort((a, b) => {
    if (a.totalDistance !== b.totalDistance) {
      return a.totalDistance - b.totalDistance;
    }
    if (a.maxDistance !== b.maxDistance) {
      return a.maxDistance - b.maxDistance;
    }
    return a.node.nodeId.localeCompare(b.node.nodeId);
  });

  return {
    failingNodeIds: [...failingNodeIds],
    commonCauses: matches,
  };
}
