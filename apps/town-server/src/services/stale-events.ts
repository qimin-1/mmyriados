/**
 * Releases events a dead consumer left in PROCESSING.
 *
 * The claim statement sets `PROCESSING` and the drain marks the batch DONE — but if
 * the process dies mid-batch (a restart, a crash, a blocked handler that never
 * returns), those rows stay `PROCESSING` forever. Nothing looks at them again: the
 * claim only sees `PENDING`, and the boot-time recovery runs once.
 *
 * Measured on the live town: 27 rows stuck this way and every new dispatch sat in
 * `PENDING` behind them. A task that had been submitted minutes earlier was still
 * QUEUED with zero tokens spent, while the queue reported work in flight that nothing
 * was doing.
 *
 * The rule is deliberately conservative — `created_at` older than the grace window,
 * which is far longer than any handler runs — so an event that is genuinely being
 * processed is never yanked out from under the worker.
 */
import type { Pool } from 'pg';

export interface StaleEventSweepResult {
  /** Rows returned to PENDING and retried. */
  readonly requeued: number;
  /** Rows whose `attempts` were already at the ceiling, sent to DEAD_LETTER. */
  readonly deadLettered: number;
}

/** An event PROCESSING for longer than this is not being processed. */
export const STALE_PROCESSING_SECONDS = 300;

/**
 * Returns stale PROCESSING events to the queue, counting the attempt.
 *
 * The attempt count is what stops a poison event from cycling forever: an event that
 * kills its handler every time it is claimed must eventually be dead-lettered rather
 * than replayed until the end of the town.
 */
export async function releaseStaleProcessingEvents(
  pool: Pool,
  options: { staleSeconds?: number; maxAttempts?: number } = {},
): Promise<StaleEventSweepResult> {
  const staleSeconds = options.staleSeconds ?? STALE_PROCESSING_SECONDS;
  const maxAttempts = options.maxAttempts ?? 5;

  /*
   * One statement decides both outcomes, so an event cannot be counted twice by two
   * sweeps racing: the row is moved in the same UPDATE that reads its attempt count.
   */
  /*
   * Staleness is measured from the CLAIM, not from creation: an event that waited six
   * minutes in PENDING and was claimed a second ago is not stale, and judging by
   * `created_at` reset it under a running handler.
   */
  const res = await pool.query<{ status: string }>(
    `UPDATE event_queue
        SET status = CASE
                       WHEN COALESCE((payload_json->>'attempts')::int, 0) + 1 >= $2
                         THEN 'DEAD_LETTER'
                       ELSE 'PENDING'
                     END,
            payload_json = payload_json
              || jsonb_build_object('attempts', COALESCE((payload_json->>'attempts')::int, 0) + 1),
            claimed_at = NULL,
            claim_owner = NULL,
            available_at = CASE
                             WHEN COALESCE((payload_json->>'attempts')::int, 0) + 1 >= $2
                               THEN available_at
                             ELSE NOW()
                           END,
            processed_at = CASE
                             WHEN COALESCE((payload_json->>'attempts')::int, 0) + 1 >= $2
                               THEN NOW()
                             ELSE NULL
                           END
      WHERE status = 'PROCESSING'
        AND COALESCE(claimed_at, created_at) <= NOW() - ($1 * INTERVAL '1 second')
      RETURNING status`,
    [staleSeconds, maxAttempts],
  );

  let requeued = 0;
  let deadLettered = 0;
  for (const row of res.rows) {
    if (row.status === 'DEAD_LETTER') deadLettered += 1;
    else requeued += 1;
  }
  return { requeued, deadLettered };
}
