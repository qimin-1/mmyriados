/**
 * The tide going out: retiring ephemeral clones that have nothing left to do.
 *
 * `TidalCloneService.retireClone` reassigns a clone's dangling tasks back to its
 * parent template and deletes the clone row, and nothing ever called it. Clones
 * therefore accumulated until `assertCloneCapacity` refused to spawn any more —
 * the tide only came in.
 */
import type { TidalCloneService } from '@ai-town/kernel-core';
import type { Pool } from 'pg';

/** A clone must have been idle this long before it is retired. */
const DEFAULT_IDLE_MINUTES = 15;

/** Upper bound per tick, so one sweep cannot stall the ticker. */
const MAX_PER_SWEEP = 10;

export async function retireIdleClones(
  pool: Pool,
  service: TidalCloneService,
  idleMinutes = DEFAULT_IDLE_MINUTES,
): Promise<number> {
  const candidates = await pool.query<{ agent_id: string }>(
    /*
     * `COALESCE(last_active_at, created_at)`: a clone that was spawned and never
     * ran anything has `last_active_at = NULL`, and in PostgreSQL
     * `NULL < NOW() - interval` evaluates to UNKNOWN, so the row never matched and
     * the reaper reported zero retirements every minute. Measured live: three
     * `worker-1__clone_*` rows idle since 2026-12-07 with NULL `last_active_at`,
     * still unarchived after four days of ticks.
     *
     * `archived_at IS NULL` keeps already-retired clones out of the scan, so the
     * sweep does not open a transaction per tick for rows that are already done.
     */
    `SELECT a.agent_id
       FROM agents a
      WHERE a.is_ephemeral_clone = TRUE
        AND a.active_task_id IS NULL
        AND a.archived_at IS NULL
        AND COALESCE(a.last_active_at, a.created_at) < NOW() - make_interval(mins => $1::int)
        AND NOT EXISTS (
          SELECT 1 FROM tasks t
           WHERE (t.assigned_agent_id = a.agent_id OR t.reviewer_agent_id = a.agent_id)
             AND t.status NOT IN ('COMPLETED', 'FAILED_ESCALATED')
        )
      ORDER BY COALESCE(a.last_active_at, a.created_at) ASC
      LIMIT $2::int`,
    [Math.max(1, Math.round(idleMinutes)), MAX_PER_SWEEP],
  );

  let retired = 0;
  for (const row of candidates.rows) {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const done = await service.retireClone(client, row.agent_id);
      await client.query('COMMIT');
      if (done) retired += 1;
    } catch {
      await client.query('ROLLBACK').catch(() => undefined);
    } finally {
      client.release();
    }
  }
  return retired;
}