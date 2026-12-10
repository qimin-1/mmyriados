/**
 * Parks tasks that cannot run because the town has no routable CHAT model.
 *
 * A missing model is not a defect in the task. The healing ladder exists to repair
 * *work*, so feeding it an infrastructure outage produces exactly what it produced
 * on the live database: every task burned three L1 retries and one L2 restart, then
 * asked foundry for a repair — and the repair failed the same way, because there was
 * still no model. One gate task left 64 `Heal repair for:` children behind.
 *
 * The task is parked instead, with a marker in `objective_spec` and an attempt
 * count, and nothing is dispatched. `resumeModelParkedTasks` puts it back once a
 * model is actually routable, bounded by `MAX_MODEL_PARK_ATTEMPTS` so a model that
 * is enabled but broken (a rejected key, say) cannot loop forever.
 */
import type { Pool } from 'pg';

/** The `objective_spec` key that makes a task resumable rather than abandoned. */
export const MODEL_PARK_REASON = 'NO_HEALTHY_MODEL';

/**
 * Whether an error means "the town has no model that can take this call".
 *
 * Checked by name, not `instanceof`: the same class reaches callers as two distinct
 * constructors — the router is loaded from its built `dist` inside the server and
 * from `src` under the test runner — so a class check silently misses the dist one.
 * That is exactly how the first version of this gate failed to fire on the live
 * server while passing its own tests.
 */
export function isNoHealthyModelError(err: unknown): boolean {
  if (typeof err !== 'object' || err === null) return false;
  const name = (err as { name?: unknown }).name;
  return name === 'NoHealthyModelError';
}

/** Attempts before a parked task is isolated instead of resumed again. */
export const MAX_MODEL_PARK_ATTEMPTS = 20;

export interface ModelParkQueue {
  enqueueEvent(
    pool: Pool,
    input: {
      eventType: string;
      targetAgentId?: string;
      priority?: number;
      payload: Record<string, unknown>;
    },
  ): Promise<{ eventId: string | number }>;
}

/**
 * Parks one task and counts the attempt.
 *
 * The count is what separates "the owner has not configured a model yet" from "the
 * configured model rejects every request": both park identically, only the second
 * one increments until the cap.
 */
export async function parkTaskForModel(
  pool: Pool,
  taskId: string,
  note?: string,
): Promise<void> {
  await pool.query(
    `UPDATE tasks
        SET status = 'QUEUED',
            objective_spec = COALESCE(objective_spec, '{}'::jsonb)
              || jsonb_build_object(
                   'parkedReason', $2::text,
                   'modelParkAttempts',
                   COALESCE((objective_spec->>'modelParkAttempts')::int, 0) + 1,
                   'modelParkNote', COALESCE($3::text, '')
                 )
      WHERE task_id = $1`,
    [taskId, MODEL_PARK_REASON, note ?? null],
  );
}

/** Frees the worker so the 3D scene shows it as available rather than busy. */
export async function releaseAgentForModel(pool: Pool, agentId: string): Promise<void> {
  await pool.query(
    `UPDATE agents
        SET lifecycle_state = 'IDLE',
            active_task_id = NULL,
            waiting_for_zone_id = NULL,
            queued_since = NULL,
            pinned_zone_id = NULL,
            current_zone_id = home_zone_id
      WHERE agent_id = $1
        AND lifecycle_state NOT IN ('SUSPENDED_QUOTA', 'SUSPENDED_APPROVAL')`,
    [agentId],
  );
}

/**
 * Whether any CHAT model could be routed right now.
 *
 * Same four conditions the router applies before it even tries a request — enabled
 * model, enabled endpoint, no active cooldown — because asking the router itself
 * would spend a request to learn the answer.
 */
export async function hasRoutableChatModel(pool: Pool): Promise<boolean> {
  const res = await pool.query(
    `SELECT 1
       FROM api_models m
       JOIN api_endpoints e ON e.endpoint_id = m.endpoint_id
      WHERE m.model_kind = 'CHAT'
        AND m.enabled
        AND e.enabled
        AND (e.cooldown_until IS NULL OR e.cooldown_until <= NOW())
      LIMIT 1`,
  );
  return (res.rowCount ?? 0) > 0;
}

export interface ModelResumeReport {
  readonly resumed: number;
  readonly isolated: number;
  readonly skippedNoModel: boolean;
}

/**
 * Re-dispatches tasks parked on the missing model.
 *
 * Runs from the maintenance ticker rather than from the model route: an endpoint can
 * become available without anyone touching `/api/models` (a cooldown expires, an
 * upstream recovers), and one tick a minute is cheap enough to be the single place
 * that answers "can the town work yet".
 */
export async function resumeModelParkedTasks(
  pool: Pool,
  queue: ModelParkQueue,
): Promise<ModelResumeReport> {
  if (!(await hasRoutableChatModel(pool))) {
    return { resumed: 0, isolated: 0, skippedNoModel: true };
  }

  const parked = await pool.query<{
    task_id: string;
    assigned_agent_id: string | null;
    attempts: number;
  }>(
    `SELECT task_id, assigned_agent_id,
            COALESCE((objective_spec->>'modelParkAttempts')::int, 0) AS attempts
       FROM tasks
      WHERE status = 'QUEUED'
        AND objective_spec->>'parkedReason' = $1
      ORDER BY created_at ASC
      LIMIT 50`,
    [MODEL_PARK_REASON],
  );

  let resumed = 0;
  let isolated = 0;
  for (const row of parked.rows) {
    if (Number(row.attempts) >= MAX_MODEL_PARK_ATTEMPTS) {
      // A model exists but the task never got past the router. That is now a task
      // the operator has to look at, not one to keep retrying.
      await pool.query(
        `UPDATE tasks
            SET status = 'FAILED_ESCALATED',
                objective_spec = objective_spec - 'parkedReason'
        WHERE task_id = $1`,
        [row.task_id],
      );
      isolated += 1;
      continue;
    }

    await pool.query(
      `UPDATE tasks
          SET objective_spec = objective_spec - 'parkedReason' - 'modelParkNote'
        WHERE task_id = $1`,
      [row.task_id],
    );
    await queue.enqueueEvent(pool, {
      eventType: 'TASK_DISPATCH',
      ...(row.assigned_agent_id ? { targetAgentId: row.assigned_agent_id } : {}),
      priority: 90,
      payload: { taskId: row.task_id, fromModelPark: true },
    });
    resumed += 1;
  }

  return { resumed, isolated, skippedNoModel: false };
}
