/**
 * The dependency set every approval entry point passes to `decideApprovalTx`.
 *
 * Three callers decide approvals -- the console route, the IM webhook, and the
 * Telegram poller -- and each one needs the same three abilities: stop a zone, wake
 * a parked task, and publish a staged zone package. Building that inline at three
 * sites is how they drift apart: one gains the staged-publish branch and the others
 * silently keep re-running the foundry round.
 *
 * Kept separate from `approval-decision.ts` because that module stays free of the
 * server context; this one is the adapter between the two.
 */
import type { TownServerContext } from '../context.js';
import type { DecideApprovalInput } from './approval-decision.js';

/** Minimal shape of the pieces the adapter needs. */
export interface ApprovalContextSlice {
  readonly pool: TownServerContext['pool'];
  readonly supervisor: Pick<TownServerContext['supervisor'], 'stopZone'>;
  readonly eventQueue: Pick<TownServerContext['eventQueue'], 'enqueueEvent'>;
  readonly foundryOrchestrator?: {
    publishZone(
      zoneSlug: string,
      zoneDir: string,
      title: string,
      taskId: string,
    ): Promise<{ ok: boolean; zoneId?: string; reason?: string }>;
  };
  readonly homeAssistant?: {
    executeServiceCall(input: {
      readonly domain: string;
      readonly service: string;
      readonly entityId: string;
    }): Promise<{ ok: boolean; response?: string; error?: string; message?: string }>;
  };
}

/**
 * Builds the deps for one decision.
 *
 * `decidedBy` is the only per-caller value: everything else is shared, and that is
 * the point — an approval means the same thing whatever channel it arrived on.
 */
export function approvalDeps(
  ctx: ApprovalContextSlice,
  decidedBy: string,
): Omit<DecideApprovalInput, 'approvalId' | 'decision'> {
  return {
    pool: ctx.pool,
    decidedBy,
    stopZone: (zoneId, reason) => ctx.supervisor.stopZone(zoneId, reason),
    enqueueDispatch: async ({ taskId, agentId, approvalId }) => {
      await ctx.eventQueue.enqueueEvent(ctx.pool, {
        eventType: 'TASK_DISPATCH',
        targetAgentId: agentId,
        urgent: true,
        priority: 100,
        payload: { taskId, resumedFromApproval: approvalId },
      });
    },
    /*
     * Publishing the staged package is what makes a NEW_ZONE_INSTALL approval
     * finish the build. Without it the generic resume re-entered the foundry
     * round and raised a second approval for the same zone, forever.
     */
    ...(ctx.foundryOrchestrator
      ? {
          publishStagedZone: ({ zoneSlug, stagedDir, title, taskId }) =>
            ctx.foundryOrchestrator!.publishZone(zoneSlug, stagedDir, title, taskId),
        }
      : {}),
    /*
     * A guarded Home Assistant service call parked on approval; granting it from
     * the console, IM or Telegram must actually perform the call, not just flip
     * the approval row to APPROVED.
     */
    ...(ctx.homeAssistant
      ? {
          executeHaServiceCall: (call) => ctx.homeAssistant!.executeServiceCall(call),
        }
      : {}),
  };
}
