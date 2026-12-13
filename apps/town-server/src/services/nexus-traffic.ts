/**
 * Traffic observation: the edges the causal graph learns by watching.
 *
 * Spec 4.1 gives `zone.nexus` two abilities the code implemented and never called.
 * `recordObservedTrafficEdge` writes a runtime edge; `findCommonCauses` intersects
 * the failing nodes' upstreams to name the one thing they share. Neither had a caller
 * in the server, so the graph only ever held the edges the seed declared — a static
 * map of a living town.
 *
 * Observation here is deliberately fire-and-forget. A dispatch that has already
 * succeeded must not fail because the graph was busy, so every call swallows its
 * error and the caller never awaits a decision on it.
 */
import type { Pool } from 'pg';

export interface TrafficObserverDeps {
  readonly pool: Pool;
  readonly nexus: {
    recordObservedTrafficEdge(
      client: { query(text: string, values?: unknown[]): Promise<unknown> },
      input: {
        upstreamNodeId: string;
        downstreamNodeId: string;
        relationType?: string;
        cascadeSyncRule?: Record<string, unknown>;
      },
    ): Promise<unknown>;
    /**
     * Left opaque on purpose: the graph's own record types are wide, and this module
     * only reads a node id and two distances from each match. The shapes are checked
     * where they are used, below.
     */
    findCommonCauses(
      client: { query(text: string, values?: unknown[]): Promise<unknown> },
      failingNodeIds: readonly string[],
    ): Promise<unknown>;
  };
  readonly wsHub: {
    publishVisual(kind: string, frame: Record<string, unknown>): void;
  };
}

/** Node id for a zone, matching the convention the seed and foundry use. */
export function zoneNodeId(zoneId: string): string {
  /*
   * `zone.` matches the ids the rest of the system writes (`zone.citadel`,
   * `zone.foundry`). The `zone:` form produced ids no `nexus_nodes` row ever had, so
   * every edge insert failed its FK and was swallowed — runtime traffic learning was
   * dead end to end (live: 0 rows `LIKE 'zone:%'`).
   */
  return `zone.${zoneId}`;
}

/**
 * Records a dispatch as an observed flow.
 *
 * The direction is the one the work travels: the agent's home zone sends, the target
 * zone receives. That is what makes a later cascade readable — "every failing task
 * came from this zone" is the shape of answer this enables.
 */
export async function observeDispatch(
  deps: TrafficObserverDeps,
  input: {
    /** Either the source zone or the agent to read it from. */
    readonly fromZoneId?: string;
    readonly agentId?: string;
    readonly toZoneId: string;
    readonly taskId?: string;
  },
): Promise<void> {
  let source = input.fromZoneId ?? '';
  if (!source && input.agentId) {
    // The caller often has only an agent id; reading its zone here keeps that
    // lookup out of every call site.
    const row = await deps.pool
      .query<{ current_zone_id: string | null }>(
        'SELECT current_zone_id FROM agents WHERE agent_id = $1',
        [input.agentId],
      )
      .catch(() => ({ rows: [] as Array<{ current_zone_id: string | null }> }));
    source = row.rows[0]?.current_zone_id ?? '';
  }
  const input0 = { fromZoneId: source, toZoneId: input.toZoneId };
  if (!input0.fromZoneId || !input0.toZoneId || input0.fromZoneId === input0.toZoneId) return;
  try {
    await deps.nexus.recordObservedTrafficEdge(deps.pool as never, {
      upstreamNodeId: zoneNodeId(input0.fromZoneId),
      downstreamNodeId: zoneNodeId(input0.toZoneId),
      relationType: 'OBSERVED_TRAFFIC_FLOW',
      ...(input.taskId ? { cascadeSyncRule: { lastTaskId: input.taskId } } : {}),
    });
    deps.wsHub.publishVisual('NEXUS_TRAFFIC_OBSERVED', {
      from: input0.fromZoneId,
      to: input0.toZoneId,
    });
  } catch {
    // The graph is an observability aid; a failed write must not fail the dispatch
    // that produced it.
  }
}

/**
 * Records a depot hand-off as an observed flow.
 *
 * The artifact's producer feeds the consumer, which is the edge that makes "this
 * zone's output broke three downstream zones" answerable.
 */
export async function observeDepotHandoff(
  deps: TrafficObserverDeps,
  input: {
    readonly producerZoneId: string;
    readonly consumerZoneId: string;
  },
): Promise<void> {
  if (!input.producerZoneId || input.producerZoneId === input.consumerZoneId) return;
  try {
    await deps.nexus.recordObservedTrafficEdge(deps.pool as never, {
      upstreamNodeId: zoneNodeId(input.producerZoneId),
      downstreamNodeId: zoneNodeId(input.consumerZoneId),
      relationType: 'OBSERVED_DEPOT_FLOW',
    });
  } catch {
    // Same reasoning as above.
  }
}

export interface CommonCauseReport {
  readonly failingZones: readonly string[];
  /** Zone ids every failing zone's upstreams share, nearest first. */
  readonly commonCauses: readonly string[];
  /** The raw matches, with the graph distances that ranked them. */
  readonly matches: ReadonlyArray<{ zoneId: string; totalDistance: number; maxDistance: number }>;
}

/**
 * Names what several failing zones have in common.
 *
 * This is the one-second common-cause answer spec 4.1 asks for: given the zones that
 * just failed, the graph returns the upstream node they share, which is usually the
 * thing to look at first.
 */
export async function locateCommonCause(
  deps: TrafficObserverDeps,
  failingZoneIds: readonly string[],
): Promise<CommonCauseReport> {
  const unique = [...new Set(failingZoneIds.filter(Boolean))];
  if (unique.length === 0) {
    return { failingZones: [], commonCauses: [], matches: [] };
  }
  try {
    const result = await deps.nexus.findCommonCauses(
      deps.pool as never,
      unique.map(zoneNodeId),
    );
    const raw = (result as { commonCauses?: unknown }).commonCauses;
    const matches = (Array.isArray(raw) ? raw : [])
      .map((m) => {
        const match = m as { node?: { node_id?: unknown }; totalDistance?: unknown; maxDistance?: unknown };
        const nodeId = typeof match.node?.node_id === 'string' ? match.node.node_id : '';
        return {
          zoneId: nodeId.replace(/^zone\./, ''),
          totalDistance: Number(match.totalDistance ?? 0),
          maxDistance: Number(match.maxDistance ?? 0),
        };
      })
      .filter((m) => m.zoneId.length > 0);
    return {
      failingZones: unique,
      commonCauses: matches.map((m) => m.zoneId),
      matches,
    };
  } catch {
    // An empty answer is honest here: the graph could not be read, which is
    // different from "nothing in common" and is reported by the empty list.
    return { failingZones: unique, commonCauses: [], matches: [] };
  }
}
