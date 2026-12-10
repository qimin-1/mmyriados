/**
 * Ticker hook: resume tasks parked because the town had no routable model.
 *
 * Thin wrapper so `maintenance-ticker` keeps its `() => Promise<number>` shape and
 * knows nothing about the queue's event type.
 */
import type { Pool } from 'pg';
import { resumeModelParkedTasks, type ModelParkQueue } from './model-park.js';

export function createModelResumeHook(
  pool: Pool,
  queue: ModelParkQueue,
): () => Promise<number> {
  return async () => {
    const report = await resumeModelParkedTasks(pool, queue);
    return report.resumed;
  };
}
