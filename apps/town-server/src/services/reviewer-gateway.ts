/**
 * The two gateway calls the reviewer runner makes, built from the pool.
 *
 * The runner's `gateway` dep wanted `recordInspectionProbe` and `approveOrRejectTask`,
 * and `ctx.gateway` has neither — the call site used `as never`, which hid it. A
 * review therefore decided correctly and then failed to apply with
 * "approveOrRejectTaskTx is not a function", leaving the task in VERIFY_PENDING
 * forever. The gateway package exports these as plain functions taking a pool and the
 * signing secret, so that is what this adapter passes.
 */
import { approveOrRejectTaskTx, recordInspectionProbeTx } from '@ai-town/zone-gateway';
import type { Pool } from 'pg';

export interface ReviewerGatewayDeps {
  readonly pool: Pool;
  readonly hmacSecret: string;
  readonly maxManagerReworks: number;
}

export function createReviewerGateway(deps: ReviewerGatewayDeps) {
  return {
    recordInspectionProbe: (input: {
      taskId: string;
      reviewerAgentId: string;
      zoneId: string;
      stepSeq: number;
      probeType: 'inspect_workspace_diff' | 'inspect_state_probe' | 'inspect_terminal_tail';
    }) =>
      recordInspectionProbeTx({
        pool: deps.pool,
        hmacSecret: deps.hmacSecret,
        taskId: input.taskId,
        reviewerAgentId: input.reviewerAgentId,
        zoneId: input.zoneId,
        stepSeq: input.stepSeq,
        probeType: input.probeType,
      }),

    approveOrRejectTask: (input: {
      taskId: string;
      reviewerAgentId: string;
      verdict: 'APPROVE' | 'REJECT';
      evidenceRef: string;
      feedback?: string;
    }) =>
      approveOrRejectTaskTx({
        pool: deps.pool,
        hmacSecret: deps.hmacSecret,
        maxManagerReworks: deps.maxManagerReworks,
        taskId: input.taskId,
        reviewerAgentId: input.reviewerAgentId,
        verdict: input.verdict,
        evidenceRef: input.evidenceRef,
        ...(input.feedback ? { feedback: input.feedback } : {}),
      }),
  };
}
