/**
 * Gap 11 — a screen tap was sent to the sentinel, which cannot touch anything.
 *
 * Both clients posted `[SCREEN_TAP] …` as a chat message to the `sentinel` agent. The
 * sentinel is a watcher: no desktop, no phone control, no task to resume, so the tap became
 * a chat line nobody acted on and the worker parked in `SUSPENDED_HUMAN_ASSIST` never saw
 * it.
 *
 * This module is the route's own logic: find the task that owns the screen, append the tap
 * to that task's handoff queue, and wake its executor. Kept out of the route file, which is
 * at its line budget.
 */
import type { Pool } from 'pg';

export interface ScreenTapInput {
  readonly zoneId: string;
  /** 0–100, as a percentage of the relayed frame. */
  readonly xPercent: number;
  readonly yPercent: number;
  /** Optional: a specific task, when the caller knows it. */
  readonly taskId?: string;
}

export interface ScreenTapResult {
  readonly ok: boolean;
  readonly taskId?: string;
  readonly agentId?: string;
  readonly reason?: string;
}

/** How many taps a single handoff keeps. A captcha needs a few, not a thousand. */
const MAX_KEPT_TAPS = 20;

/**
 * Records one tap against the task that owns the screen and wakes its executor.
 *
 * The task is the one in `SUSPENDED_HUMAN_ASSIST` for the zone — that status means
 * exactly "parked waiting for a person". With several, the newest wins: the owner is
 * looking at the frame that was relayed most recently.
 *
 * The tap is appended to `objective_spec.screenTaps`, where the worker's context builder
 * already looks for its handoff data, and a `TASK_DISPATCH` at priority 100 wakes the
 * assignee — the same shape the OTP delivery uses, because it is the same situation.
 */
export async function registerScreenTap(
  pool: Pool,
  enqueue: (input: {
    eventType: string;
    targetAgentId: string;
    coalesceKey: string;
    priority: number;
    payload: Record<string, unknown>;
  }) => Promise<unknown>,
  input: ScreenTapInput,
): Promise<ScreenTapResult> {
  const x = Math.min(100, Math.max(0, Math.round(input.xPercent * 100) / 100));
  const y = Math.min(100, Math.max(0, Math.round(input.yPercent * 100) / 100));

  const found = input.taskId
    ? await pool.query<{ task_id: string; assigned_agent_id: string | null }>(
        `SELECT task_id, assigned_agent_id FROM tasks
          WHERE task_id = $1 AND status = 'SUSPENDED_HUMAN_ASSIST'`,
        [input.taskId],
      )
    : await pool.query<{ task_id: string; assigned_agent_id: string | null }>(
        `SELECT task_id, assigned_agent_id FROM tasks
          WHERE target_zone_id = $1 AND status = 'SUSPENDED_HUMAN_ASSIST'
          ORDER BY created_at DESC
          LIMIT 1`,
        [input.zoneId],
      );

  const row = found.rows[0];
  if (!row) {
    return { ok: false, reason: `no task is waiting for a person in ${input.zoneId}` };
  }

  /*
   * One statement, and it is the correct one.
   *
   * `jsonb_set` cannot index into an array, so the array is rebuilt: the existing taps
   * plus the new one, ordered newest-first and cut to the cap. `jsonb_agg` over an empty
   * source returns NULL, which `COALESCE` turns back into `[]` — that is why an empty
   * history still writes an array rather than null.
   */
  await pool.query(
    `UPDATE tasks
        SET objective_spec = jsonb_set(
              COALESCE(objective_spec, '{}'::jsonb),
              '{screenTaps}',
              COALESCE((
                SELECT jsonb_agg(entry ORDER BY ord DESC)
                  FROM (
                    SELECT entry, ord
                      FROM jsonb_array_elements(
                             COALESCE(objective_spec->'screenTaps', '[]'::jsonb) ||
                             jsonb_build_array(
                               jsonb_build_object('x', $2::numeric, 'y', $3::numeric, 'at', NOW())
                             )
                           ) WITH ORDINALITY AS t(entry, ord)
                     ORDER BY ord DESC
                     LIMIT $4
                  ) AS recent
              ), '[]'::jsonb)
            )
      WHERE task_id = $1`,
    [row.task_id, x, y, MAX_KEPT_TAPS],
  );

  if (row.assigned_agent_id) {
    await enqueue({
      eventType: 'TASK_DISPATCH',
      targetAgentId: row.assigned_agent_id,
      coalesceKey: `screen-tap:${row.task_id}`,
      priority: 100,
      payload: {
        taskId: row.task_id,
        kind: 'SCREEN_TAP',
        x,
        y,
        note: '主人在接力画面上点了一下，坐标在 objective_spec.screenTaps',
      },
    }).catch(() => undefined);
  }

  return {
    ok: true,
    taskId: row.task_id,
    ...(row.assigned_agent_id ? { agentId: row.assigned_agent_id } : {}),
  };
}
