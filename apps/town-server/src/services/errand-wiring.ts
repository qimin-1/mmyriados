/**
 * Wires the errand sweep to the town: where an auto-delegated errand becomes a task.
 *
 * Lives outside index.ts (at the 800-line rail). The sweep itself is in
 * `errand-reminders.ts` and knows nothing about tasks; this is the one place that
 * decides an AUTO_DELEGATE errand is work for the mayor.
 */
import type { Pool } from 'pg';

export interface ErrandWiringDeps {
  readonly pool: Pool;
  readonly ownerTimezone: string;
  readonly wsHub: {
    publishAlert(kind: string, frame: Record<string, unknown>): void;
    publishVisual(kind: string, frame: Record<string, unknown>): void;
  };
  readonly imNotifier?: unknown;
  /** Enqueues the dispatch for a task that was just created. */
  readonly enqueueDispatch: (input: {
    readonly taskId: string;
    readonly agentId: string;
    readonly itemId: string;
  }) => Promise<unknown>;
}

/**
 * Builds the `sweepErrands` dependency for the maintenance ticker.
 *
 * An `AUTO_DELEGATE` item becomes a normal task assigned to the mayor in the
 * citadel, dispatched through the same queue as everything else — a second dispatch
 * path would be a second place for RBAC and lease rules to drift.
 */
export function createErrandSweep(deps: ErrandWiringDeps): () => Promise<{
  reminded: number;
  advanced: number;
  dispatched: number;
}> {
  return async () => {
    const { sweepErrands } = await import('./errand-reminders.js');
    return sweepErrands({
      pool: deps.pool,
      ownerTimezone: deps.ownerTimezone,
      wsHub: deps.wsHub,
      ...(deps.imNotifier ? { imNotifier: deps.imNotifier as never } : {}),
      dispatchErrand: async ({ itemId, title, category }) => {
        const created = await deps.pool.query<{ task_id: string }>(
          `INSERT INTO tasks (target_zone_id, assigned_agent_id, title, objective_spec, priority, status)
           VALUES ('zone.citadel', 'mayor', $1, $2::jsonb, 70, 'QUEUED')
           RETURNING task_id`,
          [
            `生活代办：${title}`.slice(0, 250),
            JSON.stringify({ kind: 'LIFE_ERRAND', itemId, category, title }),
          ],
        );
        const taskId = created.rows[0]?.task_id;
        if (!taskId) return { ok: false };
        await deps.enqueueDispatch({ taskId, agentId: 'mayor', itemId });
        return { ok: true, taskId };
      },
    });
  };
}
