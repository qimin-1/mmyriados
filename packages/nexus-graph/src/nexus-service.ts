import {
  CausalDimensionSchema,
  type CausalDimension,
} from '@ai-town/shared-types';
import type { PgQueryable } from '@ai-town/kernel-core';
import {
  computeBlastRadius,
  computeCommonCauses,
  type BlastRadiusPreview,
  type CommonCausesResult,
  type NexusBindingMode,
  type NexusEdgeRecord,
  type NexusHealthState,
  type NexusNodeRecord,
} from './graph-algorithms.js';

export interface UpsertNexusNodeInput {
  readonly nodeId: string;
  readonly causalDimension?: CausalDimension;
  readonly nodeType: string;
  readonly displayName: string;
  readonly configPointer?: Record<string, unknown>;
  readonly healthState?: NexusHealthState | string;
}

export interface UpsertNexusEdgeInput {
  readonly upstreamNodeId: string;
  readonly downstreamNodeId: string;
  readonly relationType: string;
  readonly bindingMode?: NexusBindingMode;
  readonly cascadeSyncRule?: Record<string, unknown>;
}

export interface RecordObservedTrafficInput {
  readonly upstreamNodeId: string;
  readonly downstreamNodeId: string;
  readonly relationType?: string;
  readonly cascadeSyncRule?: Record<string, unknown>;
}

export interface CascadeSyncPatch {
  readonly endpointUrl?: string;
  readonly secretAlias?: string;
  readonly configVersion?: number;
  readonly metadata?: Record<string, unknown>;
}

export interface CascadeNodeVerification {
  readonly nodeId: string;
  readonly ok: boolean;
  readonly healthState: string;
  readonly detail?: string;
}

export interface CascadeSyncResult {
  readonly rootNodeId: string;
  readonly syncedNodeIds: readonly string[];
  readonly skippedNodeIds: readonly string[];
  readonly verifications: readonly CascadeNodeVerification[];
  readonly allVerified: boolean;
}

export type NexusNodeVerifier = (
  node: NexusNodeRecord,
  patch: CascadeSyncPatch,
) => Promise<{ ok: boolean; detail?: string }> | { ok: boolean; detail?: string };

interface NexusNodeRow {
  node_id: string;
  causal_dimension: string;
  node_type: string;
  display_name: string;
  config_pointer_json: Record<string, unknown> | null;
  health_state: string;
  updated_at: Date | string;
}

interface NexusEdgeRow {
  edge_id: string;
  upstream_node_id: string;
  downstream_node_id: string;
  relation_type: string;
  binding_mode: NexusBindingMode;
  cascade_sync_rule: Record<string, unknown> | null;
  last_traversed_at: Date | string;
}

function toDate(val: Date | string): Date {
  return val instanceof Date ? val : new Date(val);
}

function mapNodeRow(row: NexusNodeRow): NexusNodeRecord {
  return {
    nodeId: row.node_id,
    causalDimension: CausalDimensionSchema.parse(row.causal_dimension),
    nodeType: row.node_type,
    displayName: row.display_name,
    configPointer: row.config_pointer_json ?? {},
    healthState: row.health_state,
    updatedAt: toDate(row.updated_at),
  };
}

function mapEdgeRow(row: NexusEdgeRow): NexusEdgeRecord {
  return {
    edgeId: row.edge_id,
    upstreamNodeId: row.upstream_node_id,
    downstreamNodeId: row.downstream_node_id,
    relationType: row.relation_type,
    bindingMode: row.binding_mode,
    cascadeSyncRule: row.cascade_sync_rule ?? {},
    lastTraversedAt: toDate(row.last_traversed_at),
  };
}

/**
 * 4-dimensional causal nexus service (`INFRA`, `WORKFLOW`, `LIFE_EVENT`, `GOAL_OUTCOME`).
 */
export class NexusGraphService {
  async upsertNode(
    client: PgQueryable,
    input: UpsertNexusNodeInput,
  ): Promise<NexusNodeRecord> {
    const dimension = CausalDimensionSchema.parse(input.causalDimension ?? 'INFRA');
    const res = await client.query<NexusNodeRow>(
      `INSERT INTO nexus_nodes (
         node_id, causal_dimension, node_type, display_name,
         config_pointer_json, health_state, updated_at
       ) VALUES ($1, $2, $3, $4, $5::jsonb, $6, NOW())
       ON CONFLICT (node_id) DO UPDATE
       SET causal_dimension = EXCLUDED.causal_dimension,
           node_type = EXCLUDED.node_type,
           display_name = EXCLUDED.display_name,
           config_pointer_json = nexus_nodes.config_pointer_json || EXCLUDED.config_pointer_json,
           health_state = EXCLUDED.health_state,
           updated_at = NOW()
       RETURNING *`,
      [
        input.nodeId,
        dimension,
        input.nodeType,
        input.displayName,
        JSON.stringify(input.configPointer ?? {}),
        input.healthState ?? 'HEALTHY',
      ],
    );
    return mapNodeRow(res.rows[0]!);
  }

  async upsertEdge(
    client: PgQueryable,
    input: UpsertNexusEdgeInput,
  ): Promise<NexusEdgeRecord> {
    const res = await client.query<NexusEdgeRow>(
      `INSERT INTO nexus_edges (
         upstream_node_id, downstream_node_id, relation_type,
         binding_mode, cascade_sync_rule, last_traversed_at
       ) VALUES ($1, $2, $3, $4, $5::jsonb, NOW())
       ON CONFLICT (upstream_node_id, downstream_node_id, relation_type) DO UPDATE
       SET binding_mode = EXCLUDED.binding_mode,
           cascade_sync_rule = nexus_edges.cascade_sync_rule || EXCLUDED.cascade_sync_rule,
           last_traversed_at = NOW()
       RETURNING *`,
      [
        input.upstreamNodeId,
        input.downstreamNodeId,
        input.relationType,
        input.bindingMode ?? 'LIVE_POINTER',
        JSON.stringify(input.cascadeSyncRule ?? {}),
      ],
    );
    return mapEdgeRow(res.rows[0]!);
  }

  /**
   * Record or refresh a runtime-sniffed `OBSERVED_TRAFFIC` causal edge.
   */
  async recordObservedTrafficEdge(
    client: PgQueryable,
    input: RecordObservedTrafficInput,
  ): Promise<NexusEdgeRecord> {
    return this.upsertEdge(client, {
      upstreamNodeId: input.upstreamNodeId,
      downstreamNodeId: input.downstreamNodeId,
      relationType: input.relationType ?? 'OBSERVED_TRAFFIC_FLOW',
      bindingMode: 'OBSERVED_TRAFFIC',
      cascadeSyncRule: input.cascadeSyncRule ?? {},
    });
  }

  async loadGraph(
    client: PgQueryable,
    dimension?: CausalDimension,
  ): Promise<{ nodes: NexusNodeRecord[]; edges: NexusEdgeRecord[] }> {
    const nodesRes = dimension
      ? await client.query<NexusNodeRow>(
          `SELECT * FROM nexus_nodes WHERE causal_dimension = $1 ORDER BY node_id ASC`,
          [CausalDimensionSchema.parse(dimension)],
        )
      : await client.query<NexusNodeRow>(`SELECT * FROM nexus_nodes ORDER BY node_id ASC`);
    const edgesRes = await client.query<NexusEdgeRow>(
      `SELECT * FROM nexus_edges ORDER BY last_traversed_at DESC`,
    );
    return {
      nodes: nodesRes.rows.map(mapNodeRow),
      edges: edgesRes.rows.map(mapEdgeRow),
    };
  }

  async previewBlastRadius(
    client: PgQueryable,
    nodeId: string,
    maxDepth: number = 16,
  ): Promise<BlastRadiusPreview> {
    const { nodes, edges } = await this.loadGraph(client);
    return computeBlastRadius(nodes, edges, nodeId, maxDepth);
  }

  /**
   * Propagate endpoint/secret/config rotations downstream and record verification status.
   */
  async cascadeSyncAndVerify(
    client: PgQueryable,
    nodeId: string,
    patch: CascadeSyncPatch,
    verifier?: NexusNodeVerifier,
  ): Promise<CascadeSyncResult> {
    const preview = await this.previewBlastRadius(client, nodeId);
    if (!preview.rootNode) {
      throw new Error(`Root nexus node not found: ${nodeId}`);
    }

    const edgeById = new Map<string, NexusEdgeRecord>(
      preview.impactedEdges.map((e) => [e.edgeId, e]),
    );
    const patchJson: Record<string, unknown> = {
      ...(patch.metadata ?? {}),
    };
    if (patch.endpointUrl !== undefined) {
      patchJson.endpointUrl = patch.endpointUrl;
    }
    if (patch.secretAlias !== undefined) {
      patchJson.secretAlias = patch.secretAlias;
    }
    if (patch.configVersion !== undefined) {
      patchJson.configVersion = patch.configVersion;
    }

    const syncedNodeIds: string[] = [];
    const skippedNodeIds: string[] = [];
    const verifications: CascadeNodeVerification[] = [];

    const targets: Array<{ node: NexusNodeRecord; autoSync: boolean }> = [
      { node: preview.rootNode, autoSync: true },
      ...preview.impactedNodes.map((impact) => {
        const edge = edgeById.get(impact.viaEdgeId);
        const autoSync = edge?.cascadeSyncRule.autoSync !== false;
        return { node: impact.node, autoSync };
      }),
    ];

    for (const target of targets) {
      if (!target.autoSync) {
        skippedNodeIds.push(target.node.nodeId);
        continue;
      }

      const mergedPointer = {
        ...target.node.configPointer,
        ...patchJson,
        lastCascadeSyncedAt: new Date().toISOString(),
      };
      const updatedRes = await client.query<NexusNodeRow>(
        `UPDATE nexus_nodes
         SET config_pointer_json = $2::jsonb,
             health_state = 'VERIFYING',
             updated_at = NOW()
         WHERE node_id = $1
         RETURNING *`,
        [target.node.nodeId, JSON.stringify(mergedPointer)],
      );
      const updatedNode = mapNodeRow(updatedRes.rows[0]!);
      syncedNodeIds.push(updatedNode.nodeId);

      const verifyOutcome = verifier
        ? await verifier(updatedNode, patch)
        : { ok: target.node.healthState !== 'UNHEALTHY', detail: 'default-pointer-sync-ok' };
      const finalHealth: NexusHealthState = verifyOutcome.ok ? 'HEALTHY' : 'DEGRADED';

      await client.query(
        `UPDATE nexus_nodes
         SET health_state = $2,
             config_pointer_json = config_pointer_json || $3::jsonb,
             updated_at = NOW()
         WHERE node_id = $1`,
        [
          updatedNode.nodeId,
          finalHealth,
          JSON.stringify({
            lastVerificationOk: verifyOutcome.ok,
            lastVerificationDetail: verifyOutcome.detail ?? null,
          }),
        ],
      );

      verifications.push({
        nodeId: updatedNode.nodeId,
        ok: verifyOutcome.ok,
        healthState: finalHealth,
        detail: verifyOutcome.detail,
      });
    }

    if (preview.impactedEdges.length > 0) {
      await client.query(
        `UPDATE nexus_edges
         SET last_traversed_at = NOW()
         WHERE edge_id = ANY($1::uuid[])`,
        [preview.impactedEdges.map((e) => e.edgeId)],
      );
    }

    return {
      rootNodeId: nodeId,
      syncedNodeIds,
      skippedNodeIds,
      verifications,
      allVerified: verifications.every((v) => v.ok),
    };
  }

  /**
   * Find common upstream causal ancestors across multiple failing nodes.
   */
  async findCommonCauses(
    client: PgQueryable,
    failingNodeIds: readonly string[],
  ): Promise<CommonCausesResult> {
    const { nodes, edges } = await this.loadGraph(client);
    return computeCommonCauses(nodes, edges, failingNodeIds);
  }
}
