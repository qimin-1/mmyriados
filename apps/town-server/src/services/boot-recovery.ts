/**
 * The startup sweep for work left behind by a crash or a restart.
 *
 * Two recovery passes existed but only one ran at boot, and it covered a single
 * status. This module is the one place that runs all of them, in the order that
 * makes each pass see the state the previous one produced, and logs what it did
 * so an operator reading the journal can tell a clean boot from a busy one.
 *
 * It lives outside index.ts because that file sits at the 800-line rail; the boot
 * sequence should read as a list of steps, not carry their implementations.
 */
import type { Pool } from 'pg';
import { EventQueueScheduler } from '@ai-town/kernel-core';
import { recoverStrandedReviews } from './review-recovery.js';
import { recoverStrandedTasks } from './stranded-task-recovery.js';

/** Minimal queue surface both passes need. */
export interface BootRecoveryQueue {
  enqueueEvent(
    pool: Pool,
    input: {
      eventType: string;
      targetAgentId?: string;
      coalesceKey?: string;
      priority?: number;
      payload: Record<string, unknown>;
    },
  ): Promise<{ eventId: string | number }>;
}

export interface BootRecoveryReport {
  readonly leasesReleased: number;
  readonly eventsRequeued: number;
  readonly agentsRecovered: number;
  readonly tasksRecovered: number;
  readonly reviewsRequeued: number;
  readonly errors: readonly string[];
}

/**
 * Runs every recovery pass and reports what happened.
 *
 * A failure in one pass is recorded and the rest still run: a broken recovery
 * query should not stop the others from releasing what they can, and the caller
 * sees the error in the report instead of an exception that aborts boot.
 */
export async function runBootRecovery(
  pool: Pool,
  queue: BootRecoveryQueue,
): Promise<BootRecoveryReport> {
  const errors: string[] = [];
  let leasesReleased = 0;
  let eventsRequeued = 0;
  let agentsRecovered = 0;
  let tasksRecovered = 0;
  let reviewsRequeued = 0;

  /*
   * The agent-level pass first: it releases expired leases and moves agents that
   * were mid-step back to DISPATCHED with a checkpoint-backed event. The
   * task-level pass below then sees those agents as free, which is what lets it
   * recognise a RUNNING task as orphaned rather than live.
   */
  try {
    // `recoverOrphanedTasks` is a method on the scheduler, not a free function:
    // it needs the queue's own enqueue path to keep the event shape consistent.
    const scheduler = new EventQueueScheduler();
    const result = await scheduler.recoverOrphanedTasks(pool);
    leasesReleased = result.releasedLeases;
    eventsRequeued = result.requeuedProcessingEvents;
    agentsRecovered = result.recoveredAgents.length;
  } catch (err) {
    errors.push(`agent recovery: ${err instanceof Error ? err.message : String(err)}`);
  }

  try {
    const result = await recoverStrandedTasks(pool, queue);
    tasksRecovered = result.running + result.queued + result.rework;
    // Not counted as "recovered": these were closed, not revived. Reported
    // separately so the boot line does not claim 107 tasks were brought back.
    if (result.abandoned > 0) {
      errors.push(`closed ${String(result.abandoned)} queued task(s) with no assigned agent`);
    }
  } catch (err) {
    errors.push(`task recovery: ${err instanceof Error ? err.message : String(err)}`);
  }

  try {
    reviewsRequeued = await recoverStrandedReviews(pool, queue);
  } catch (err) {
    errors.push(`review recovery: ${err instanceof Error ? err.message : String(err)}`);
  }

  const report: BootRecoveryReport = {
    leasesReleased,
    eventsRequeued,
    agentsRecovered,
    tasksRecovered,
    reviewsRequeued,
    errors,
  };

  /*
   * Logged here rather than at the call site: the boot sequence in index.ts reads
   * as a list of steps, and this report is the only thing an operator needs from
   * it. Silence means nothing was stranded, which is the normal case.
   */
  if (recovered(report) > 0 || errors.length > 0) {
    console.log(
      `[recovery] agents=${String(agentsRecovered)} tasks=${String(tasksRecovered)} ` +
        `reviews=${String(reviewsRequeued)} leases=${String(leasesReleased)} events=${String(eventsRequeued)}`,
    );
  }
  for (const error of errors) {
    console.error('[recovery]', error);
  }

  return report;
}

/** How many units of work the sweep put back. */
function recovered(report: BootRecoveryReport): number {
  return report.agentsRecovered + report.tasksRecovered + report.reviewsRequeued;
}
