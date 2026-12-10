/**
 * Recording a dispatch on the causal graph, as one call.
 *
 * The dispatcher needs this after a successful dispatch, and the body is six lines of
 * fire-and-forget. Keeping it here means the dispatcher stays inside its 800-line rail
 * and the "observation must never fail the work" rule has exactly one home.
 */
import type { Pool } from 'pg';

export interface ObservationPorts {
  readonly pool: Pool;
  readonly nexus?: {
    recordObservedTrafficEdge(
      client: unknown,
      input: {
        upstreamNodeId: string;
        downstreamNodeId: string;
        relationType?: string;
        cascadeSyncRule?: Record<string, unknown>;
      },
    ): Promise<unknown>;
  };
  readonly describeAgentZone?: (agentId: string) => Promise<string | null>;
}

/**
 * Records that work flowed from the agent's zone to the target zone.
 *
 * Returns immediately; the write happens in the background. A dispatch that already
 * succeeded must not fail because the graph was busy.
 */
export function observeDispatchFireAndForget(
  ports: ObservationPorts,
  input: {
    readonly agentId: string;
    readonly targetZoneId: string;
    readonly taskId: string;
  },
): void {
  if (!ports.nexus) return;
  void (async () => {
    const from = (await ports.describeAgentZone?.(input.agentId)) ?? '';
    if (!from || from === input.targetZoneId) return;
    try {
      await ports.nexus!.recordObservedTrafficEdge(ports.pool, {
        upstreamNodeId: `zone:${from}`,
        downstreamNodeId: `zone:${input.targetZoneId}`,
        relationType: 'OBSERVED_TRAFFIC_FLOW',
        cascadeSyncRule: { lastTaskId: input.taskId },
      });
    } catch {
      // Observability must not fail the work.
    }
  })();
}
