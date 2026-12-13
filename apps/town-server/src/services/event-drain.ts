/**
 * The one consumer loop that turns claimed events into work.
 *
 * Every event the queue hands over must end in exactly one of two states: DONE,
 * or back in the queue with its attempt counted. The distinction matters because
 * `dispatchOne` reports failure by returning `handled: false` rather than by
 * throwing — a loop that marked the whole batch done would silently record
 * success for work that never ran, which is how eleven events were left
 * PROCESSING on the live database.
 *
 * It lives here rather than inline in index.ts because that file sits at the
 * 800-line rail.
 */
import type { Pool } from 'pg';

/** The queue surface this loop needs. */
export interface DrainQueue {
  // A boolean lets the caller report a lost claim; implementations may return void.
  markDone(pool: Pool, eventId: EventId, generation?: number): Promise<void | boolean>;
  retryOrDeadLetter(
    pool: Pool,
    eventId: EventId,
    reason: string,
    maxAttempts?: number,
  ): Promise<boolean>;
}

/** The dispatcher surface this loop needs. */
export interface DrainDispatcher {
  dispatchBatch(
    events: readonly never[],
  ): Promise<ReadonlyArray<{ eventId: EventId; handled: boolean; detail?: string }>>;
}

/** A claimed event as this loop sees it. */
/** Event ids arrive as a bigint string from PG and as a number after mapping. */
export type EventId = string | number;

export interface DrainedEvent {
  readonly eventId: EventId;
  /** The claim the batch was handed out under; settlement echoes it back. */
  readonly claimGeneration?: number;
}

export interface DrainResult {
  readonly done: number;
  readonly requeued: number;
  readonly deadLettered: number;
}

/**
 * Dispatches a claimed batch and settles every event according to what the
 * handler reported.
 *
 * Both counts are returned so a caller (or a probe) can assert that the queue
 * drains to zero rather than growing a PROCESSING backlog.
 */
export async function drainEventBatch(
  pool: Pool,
  queue: DrainQueue,
  dispatcher: DrainDispatcher,
  events: readonly DrainedEvent[],
): Promise<DrainResult> {
  const outcomes = await dispatcher.dispatchBatch(events as readonly never[]);
  const byId = new Map(outcomes.map((o) => [o.eventId, o]));

  let done = 0;
  let requeued = 0;
  let deadLettered = 0;

  for (const event of events) {
    const outcome = byId.get(event.eventId);
    if (outcome?.handled) {
      /*
       * A `false` here means another claimant already owns this row: the work this
       * generation did must not close it. Counted as requeued, not done, so the
       * summary reports that something was not settled.
       */
      const closed = await queue.markDone(pool, event.eventId, event.claimGeneration);
      if (closed === false) requeued += 1;
      else done += 1;
      continue;
    }
    const stillQueued = await queue.retryOrDeadLetter(
      pool,
      event.eventId,
      outcome?.detail ?? 'handler reported unhandled',
    );
    if (stillQueued) requeued += 1;
    else deadLettered += 1;
  }

  return { done, requeued, deadLettered };
}
