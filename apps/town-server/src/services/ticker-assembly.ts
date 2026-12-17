/**
 * Assembles the maintenance ticker.
 *
 * index.ts sits at the 800-line rail and the ticker's dependency list has grown to
 * eight duties; keeping the assembly here means the boot sequence stays a list of
 * steps. Nothing in this file makes a decision — it wires existing services to the
 * ticker's hooks.
 */
import type { Pool } from 'pg';
import { TidalCloneService } from '@ai-town/kernel-core';
import { retireIdleClones } from './clone-reaper.js';
import { MaintenanceTicker } from './maintenance-ticker.js';
import { createErrandSweep } from './errand-wiring.js';
import { resumeQuotaOnDayRoll } from './quota-lifecycle.js';
import { releaseStaleProcessingEvents } from './stale-events.js';
import { createModelResumeHook } from './model-resume-wiring.js';
import { sweepSilentRunningTasks } from './running-task-sweep.js';
import { sweepOrphanedAsyncParents } from './async-parent-wake.js';
import { redispatchStrandedQueuedTasks } from './queued-redispatch.js';
import { syncOpenRuns, type DispatchPort } from './workflow-runner.js';
import { syncExpectedRuns } from './expected-runs.js';
import { scanDueWaits } from './autonomy-coordination-service.js';
import { runV72RuntimeMaintenanceTick } from './v72-engine-hooks.js';
import { scanUnreconciledDeliveries } from './delivery-intent-service.js';
import { expireDecisionItems } from './decision-service.js';
import type { ModelParkQueue } from './model-park.js';

export interface TickerAssemblyDeps {
  readonly pool: Pool;
  readonly ownerTimezone: string;
  readonly imNotifier: unknown;
  readonly wsHub: unknown;
  readonly configStore: unknown;
  readonly gateway: { reapExpiredLeases(): Promise<unknown[]> };
  readonly selfHealing: { auditSweep(): Promise<{
    eventsPruned: number;
    leasesPruned: number;
    timersPaused: number;
  }> };
  readonly depot: { pruneTemporaryArtifacts(days: number): Promise<number> };
  /**
   * Queues a TASK_DISPATCH for a task this assembly just created.
   *
   * Two shapes reach it — an errand carries its ledger item, the quota rollover
   * carries the reason it resumed — so both fields are optional and the caller
   * decides what its queue payload needs.
   */
  readonly enqueueDispatch: (input: {
    readonly taskId: string;
    readonly agentId: string;
    readonly itemId?: string;
    readonly reason?: string;
  }) => Promise<unknown>;
  /** Queue surface for the model-parked resume pass. Absent leaves it off. */
  readonly modelParkQueue?: ModelParkQueue;
  /**
   * Agents this process is executing right now.
   *
   * The sweep's database tests cannot see an in-memory hop, so the executor
   * passes its own abort-controller map here: a task this process owns is
   * never touched, whatever the rows say.
   */
  readonly liveAgentIds?: () => ReadonlySet<string>;
  /** Lets a run-created task dispatch through the same queue as every other task. */
  readonly workflowDispatch?: DispatchPort;
}

/** Builds the ticker with every wall-clock duty the spec names. */
export function createMaintenanceTicker(deps: TickerAssemblyDeps): MaintenanceTicker {
  return new MaintenanceTicker({
    pool: deps.pool,
    imNotifier: deps.imNotifier as never,
    wsHub: deps.wsHub as never,
    configStore: deps.configStore as never,
    ownerTimezone: deps.ownerTimezone,
    tickIntervalMs: 60_000,
    // A crashed executor still holds its slot until someone releases it.
    reapLeases: async () => (await deps.gateway.reapExpiredLeases()).length,
    // An event whose consumer died mid-batch blocks the queue behind it forever.
    releaseStaleEvents: () => releaseStaleProcessingEvents(deps.pool),
    // A clone idle for fifteen minutes is dissolved; its tasks go back to the parent.
    retireIdleClones: async () => retireIdleClones(deps.pool, new TidalCloneService()),
    // A run's node status is derived from task facts; nobody has to open the page.
    syncWorkflowRuns: async () => {
      if (!deps.workflowDispatch) return 0;
      return syncOpenRuns({ pool: deps.pool, dispatch: deps.workflowDispatch }, 20);
    },
    // §06.4: enumerate expected periods even when no trigger ever fired.
    syncExpectedRuns: async () => {
      const result = await syncExpectedRuns(deps.pool, { ownerTimezone: deps.ownerTimezone });
      return { inserted: result.inserted, missed: result.missed };
    },
    // §02.5: an expired item stops being open even if nobody looks at it.
    expireDecisionItems: () => expireDecisionItems(deps.pool),
    scanDueWaits: async () => {
      const n = await scanDueWaits(deps.pool);
      await runV72RuntimeMaintenanceTick(deps.pool, deps.wsHub as never);
      return n;
    },
    scanUnreconciledDeliveries: () => scanUnreconciledDeliveries(deps.pool),
    // Spec 6.3 / 11: the 04:00 sweep and the depot prune were both manual-only.
    runAuditSweep: () => deps.selfHealing.auditSweep(),
    pruneDepot: () => deps.depot.pruneTemporaryArtifacts(7),
    // Spec 5.3: the daily allowance is per owner-local day, so a task parked on
    // budget resumes when the owner's day changes rather than waiting to be noticed.
    resumeQuotaOnDayRoll: () =>
      resumeQuotaOnDayRoll(deps.pool, deps.ownerTimezone, ({ taskId, agentId, reason }) =>
        deps.enqueueDispatch({ taskId, agentId, itemId: '', reason }),
      ),
    // Spec 7.1.1 / table 32: errand reminders and recurrence roll-forward.
    sweepErrands: createErrandSweep({
      pool: deps.pool,
      ownerTimezone: deps.ownerTimezone,
      wsHub: deps.wsHub as never,
      ...(deps.imNotifier ? { imNotifier: deps.imNotifier } : {}),
      // The errand dispatcher carries an item id; the quota path carries a reason.
      // Both end as one TASK_DISPATCH, so the caller's hook is wrapped per shape.
      enqueueDispatch: ({ taskId, agentId, itemId }) =>
        deps.enqueueDispatch({ taskId, agentId, itemId }),
    }),
    // A task parked on "no routable model" comes back when one is routable again.
    // Nothing else watches that condition: the model route only fires on an edit,
    // and a cooldown expiring is not an edit.
    ...(deps.modelParkQueue ? { resumeModelParked: createModelResumeHook(deps.pool, deps.modelParkQueue) } : {}),
    /*
     * A task RUNNING with no lease, no checkpoint and no queued event is not
     * waiting on a slow model — it is waiting on nothing. Measured live: two
     * such tasks for eight hours with zero tokens.
     */
    ...(deps.modelParkQueue
      ? {
          sweepSilentRunning: () =>
            sweepSilentRunningTasks(deps.pool, deps.modelParkQueue!, {
              ...(deps.liveAgentIds ? { liveAgentIds: deps.liveAgentIds() } : {}),
            }),
          // A parent parked on a child that already finished keeps an agent out of
          // the roster forever: nothing else looks at pending_async_job_ref.
          sweepOrphanedAsyncParents: () => sweepOrphanedAsyncParents(deps.pool),
          // The boot sweep covers this shape once; a task that reaches QUEUED later
          // has no periodic consumer at all.
          redispatchStrandedQueued: () => redispatchStrandedQueuedTasks(deps.pool),
        }
      : {}),
  });
}
