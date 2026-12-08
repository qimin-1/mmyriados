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
    `SELECT a.agent_id
       FROM agents a
      WHERE a.is_ephemeral_clone = TRUE
        AND a.active_task_id IS NULL
        AND a.last_active_at < NOW() - make_interval(mins => $1::int)
        AND NOT EXISTS (
          SELECT 1 FROM tasks t
           WHERE (t.assigned_agent_id = a.agent_id OR t.reviewer_agent_id = a.agent_id)
             AND t.status NOT IN ('COMPLETED', 'FAILED_ESCALATED')
        )
      ORDER BY a.last_active_at ASC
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