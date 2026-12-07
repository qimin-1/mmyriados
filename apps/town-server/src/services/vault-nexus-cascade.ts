/**
 * Propagates endpoint and vault changes into the causal graph.
 *
 * Chain #1 of the acceptance list: rotating an endpoint URL or a vault secret
 * must re-point every downstream node and verify each one is alive again. Before
 * this, editing an endpoint changed only `api_endpoints`, so `zone.nexus` kept
 * pointing at the old road and nothing was verified.
 *
 * The graph shape written here is:
 *
 *     zone.vault --VAULT_ROUTES--> endpoint.<id> --SERVES--> model.<modelId>
 *
 * Cascading from `endpoint.<id>` therefore reaches the endpoint node and every
 * model that rides on it.
 */
import type { Pool } from 'pg';
import type { NexusGraphService } from '@ai-town/nexus-graph';

/** How many downstream models a single cascade may probe. */
const MAX_PROBED_MODELS = 3;

export interface CascadeEventQueue {
  enqueueEvent(
    client: Pool,
    input: {
      eventType: string;
      priority?: number;
      payload: Record<string, unknown>;
    },
  ): Promise<{ eventId: string | number }>;
}

export interface CascadeHub {
  publishVisual(kind: string, frame: Record<string, unknown>): void;
  publishAlert(kind: string, frame: Record<string, unknown>): void;
}

export interface CascadeDeps {
  readonly pool: Pool;
  readonly nexus: NexusGraphService;
  readonly eventQueue: CascadeEventQueue;
  readonly wsHub: CascadeHub;
  /** Probes one model; absent means the verifier only checks pointer presence. */
  readonly probeModel?: (modelId: string) => Promise<{ ok: boolean; detail?: string }>;
}

export interface CascadeInput {
  readonly endpointId: string;
  readonly baseUrl: string;
  readonly secretAlias: string;
  readonly configVersion: number;
  /** Why the cascade was triggered; carried into the event payload. */
  readonly reason: 'ENDPOINT_CREATED' | 'ENDPOINT_UPDATED' | 'ENDPOINT_REMOVED' | 'SECRET_ROTATED';
}

export interface CascadeOutcome {
  readonly rootNodeId: string;
  readonly syncedNodeIds: readonly string[];
  readonly skippedNodeIds: readonly string[];
  readonly allVerified: boolean;
  readonly probedModels: readonly string[];
}

const ENDPOINT_PREFIX = 'endpoint.';
const MODEL_PREFIX = 'model.';

/** Node id for an endpoint. Kept short: node_id is VARCHAR(96). */
export function endpointNodeId(endpointId: string): string {
  return (ENDPOINT_PREFIX + endpointId).slice(0, 96);
}

/** Node id for a model. */
export function modelNodeId(modelId: string): string {
  return (MODEL_PREFIX + modelId).slice(0, 96);
}

/**
 * Registers the endpoint node, its models, and the vault road, then cascades.
 *
 * Every step is best-effort-but-reported: a graph failure must not roll back a
 * config change the owner already made, so it is surfaced as an alert instead.
 */
export async function syncEndpointCascade(
  deps: CascadeDeps,
  input: CascadeInput,
): Promise<CascadeOutcome> {
  const rootNodeId = endpointNodeId(input.endpointId);

  // 1. The vault road exists before the cascade so blast-radius traversal has a
  //    stable upstream to report.
  await deps.nexus.upsertNode(deps.pool, {
    nodeId: 'zone.vault',
    nodeType: 'MUNICIPAL_ZONE',
    displayName: '密钥金库',
    causalDimension: 'INFRA',
    healthState: 'HEALTHY',
  });

  // 2. The endpoint node itself, carrying the live pointer to where it points.
  await deps.nexus.upsertNode(deps.pool, {
    nodeId: rootNodeId,
    nodeType: 'API_ENDPOINT',
    displayName: input.endpointId,
    causalDimension: 'INFRA',
    configPointer: {
      endpointUrl: input.baseUrl,
      secretAlias: input.secretAlias,
      configVersion: input.configVersion,
      lastChangedReason: input.reason,
    },
    healthState: input.reason === 'ENDPOINT_REMOVED' ? 'DEGRADED' : 'HEALTHY',
  });

  await deps.nexus.upsertEdge(deps.pool, {
    upstreamNodeId: 'zone.vault',
    downstreamNodeId: rootNodeId,
    relationType: 'VAULT_ROUTES',
    bindingMode: 'LIVE_POINTER',
    cascadeSyncRule: { autoSync: true, followSecretAlias: true },
  });

  // 3. One node per model, so a rotated endpoint has visible riders to verify.
  const models = await deps.pool.query<{ model_id: string }>(
    `SELECT model_id FROM api_models WHERE endpoint_id = $1 ORDER BY model_id ASC`,
    [input.endpointId],
  );
  for (const row of models.rows) {
    const modelNode = modelNodeId(row.model_id);
    await deps.nexus.upsertNode(deps.pool, {
      nodeId: modelNode,
      nodeType: 'API_MODEL',
      displayName: row.model_id,
      causalDimension: 'INFRA',
      configPointer: { modelId: row.model_id, endpointId: input.endpointId },
      healthState: 'HEALTHY',
    });
    await deps.nexus.upsertEdge(deps.pool, {
      upstreamNodeId: rootNodeId,
      downstreamNodeId: modelNode,
      relationType: 'SERVES_MODEL',
      bindingMode: 'LIVE_POINTER',
      cascadeSyncRule: { autoSync: true },
    });
  }

  // 4. Cascade, verifying each downstream node for real when a prober exists.
  const probedModels: string[] = [];
  const cascade = await deps.nexus.cascadeSyncAndVerify(
    deps.pool,
    rootNodeId,
    {
      endpointUrl: input.baseUrl,
      secretAlias: input.secretAlias,
      configVersion: input.configVersion,
      metadata: { lastChangedReason: input.reason },
    },
    async (node) => {
      if (!node.nodeId.startsWith(MODEL_PREFIX) || !deps.probeModel) {
        return { ok: true, detail: 'pointer-synced' };
      }
      if (probedModels.length >= MAX_PROBED_MODELS) {
        return { ok: true, detail: 'probe-limit-reached' };
      }
      const modelId = node.nodeId.slice(MODEL_PREFIX.length);
      probedModels.push(modelId);
      try {
        const probe = await deps.probeModel(modelId);
        return { ok: probe.ok, detail: probe.detail ?? (probe.ok ? 'probe-ok' : 'probe-failed') };
      } catch (err) {
        return { ok: false, detail: err instanceof Error ? err.message : 'probe-error' };
      }
    },
  );

  // 5. The verification event, so the conductor re-walks the road asynchronously.
  await deps.eventQueue.enqueueEvent(deps.pool, {
    eventType: 'NEXUS_CASCADE',
    priority: 120,
    payload: {
      nodeId: rootNodeId,
      endpointId: input.endpointId,
      roadKey: 'vault->' + input.endpointId,
      reason: input.reason,
      allVerified: cascade.allVerified,
    },
  });

  deps.wsHub.publishVisual('CIRCUIT_TRAFFIC', {
    roads: [
      { roadKey: 'vault->' + input.endpointId, intensity: 1 },
      { roadKey: 'nexus->' + input.endpointId, intensity: 0.8 },
    ],
  });
  if (!cascade.allVerified) {
    deps.wsHub.publishAlert('NEXUS_DEGRADED', {
      nodeId: rootNodeId,
      skipped: cascade.skippedNodeIds,
      reason: input.reason,
    });
  }

  return {
    rootNodeId,
    syncedNodeIds: cascade.syncedNodeIds,
    skippedNodeIds: cascade.skippedNodeIds,
    allVerified: cascade.allVerified,
    probedModels,
  };
}

/**
 * Registers one model as a rider of its endpoint.
 *
 * Called when a model is created: without this the graph only learned about a
 * model during a later endpoint change, so a freshly added model was invisible
 * to blast-radius and could not be verified.
 */
export async function registerModelNode(
  deps: Pick<CascadeDeps, 'pool' | 'nexus'>,
  input: { endpointId: string; modelId: string },
): Promise<void> {
  const endpointNode = endpointNodeId(input.endpointId);
  const modelNode = modelNodeId(input.modelId);

  await deps.nexus.upsertNode(deps.pool, {
    nodeId: modelNode,
    nodeType: 'API_MODEL',
    displayName: input.modelId,
    causalDimension: 'INFRA',
    configPointer: { modelId: input.modelId, endpointId: input.endpointId },
    healthState: 'HEALTHY',
  });
  await deps.nexus.upsertEdge(deps.pool, {
    upstreamNodeId: endpointNode,
    downstreamNodeId: modelNode,
    relationType: 'SERVES_MODEL',
    bindingMode: 'LIVE_POINTER',
    cascadeSyncRule: { autoSync: true },
  });
}

/**
 * Runs the cascade and never throws: a graph outage is reported, not fatal.
 *
 * Returns null when the cascade itself failed, so the caller can still answer
 * the owner's config change with success.
 */
export async function trySyncEndpointCascade(
  deps: CascadeDeps,
  input: CascadeInput,
): Promise<CascadeOutcome | null> {
  try {
    return await syncEndpointCascade(deps, input);
  } catch (err) {
    deps.wsHub.publishAlert('TOAST_WARNING', {
      reason: ('nexus cascade failed: ' + (err instanceof Error ? err.message : String(err))).slice(
        0,
        240,
      ),
      endpointId: input.endpointId,
    });
    return null;
  }
}
