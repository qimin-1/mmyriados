/**
 * The one place a pending approval is decided (spec §1.3, §8.2).
 *
 * The logic lived inline in the HTTP route, which meant any second entry point
 * — an IM card, a phone approval, a future auto-approver — would have had to
 * re-implement "approve, then resume the parked task and wake its agent". That
 * is the shape that ends in two behaviours that disagree. Both callers now go
 * through `decideApprovalTx`.
 *
 * Side effects are limited to what the decision implies: a DELETE_ZONE approval
 * deletes the zone, and an approval on a parked task requeues it and dispatches
 * the agent. A rejection deliberately does nothing to the parked task beyond the
 * status change — the task's own settlement path handles the rest.
 */
import type { Pool } from 'pg';

export type ApprovalDecision = 'APPROVED' | 'REJECTED';

export interface DecideApprovalInput {
  readonly pool: Pool;
  readonly approvalId: string;
  readonly decision: ApprovalDecision;
  readonly decidedBy: string;
  /** Stops a zone when a DELETE_ZONE approval is granted. */
  readonly stopZone?: (
    zoneId: string,
    reason: 'IDLE_TIMEOUT' | 'LRU_EVICTION' | 'STOPPED',
  ) => Promise<unknown>;
  /** Queues the wakeup that resumes a parked task. */
  readonly enqueueDispatch?: (input: {
    taskId: string;
    agentId: string;
    approvalId: string;
  }) => Promise<unknown>;
  /**
   * Publishes an already-staged zone package.
   *
   * A NEW_ZONE_INSTALL or VAULT_SECRET_REQUIRED approval parks a build whose
   * package is finished and sitting in `stagedDir`. Resuming that task would run
   * the foundry round again, call pi again, and raise a second approval for the
   * same zone -- a loop the operator can never approve their way out of. This
   * publishes the staged package directly instead.
   */
  readonly publishStagedZone?: (input: {
    readonly zoneId: string;
    readonly zoneSlug: string;
    readonly stagedDir: string;
    readonly title: string;
    readonly taskId: string;
  }) => Promise<{ ok: boolean; zoneId?: string; reason?: string }>;
}

export interface DecideApprovalResult {
  readonly ok: boolean;
  readonly reason?: string;
  readonly approval?: Record<string, unknown>;
  /** What the decision actually changed, for the caller's log or chat reply. */
  readonly effects: {
    readonly zoneDeleted?: string;
    readonly taskResumed?: string;
    readonly agentDispatched?: string;
    /** Set when the approval published a parked zone package. */
    readonly zonePublished?: string;
  };
}

/**
 * Records a decision and applies its consequences.
 *
 * The UPDATE is guarded by `status = 'PENDING'`, so a second decision on the
 * same row (a double tap, an IM retry) returns "already decided" instead of
 * applying the effects twice.
 */
export async function decideApprovalTx(
  input: DecideApprovalInput,
): Promise<DecideApprovalResult> {
  const res = await input.pool.query<Record<string, unknown>>(
    `UPDATE approval_requests
        SET status = $2, decided_by = $3, decided_at = NOW()
      WHERE approval_id = $1 AND status = 'PENDING'
      RETURNING *`,
    [input.approvalId, input.decision, input.decidedBy],
  );
  const approval = res.rows[0];
  if (!approval) {
    return { ok: false, reason: 'pending approval not found (already decided or unknown)', effects: {} };
  }

  const effects: {
    zoneDeleted?: string;
    taskResumed?: string;
    agentDispatched?: string;
    zonePublished?: string;
  } = {};

  if (input.decision === 'APPROVED') {
    const frozen = (approval['frozen_call_args'] as Record<string, unknown>) ?? {};

    /*
     * A parked zone build publishes its staged package, then settles the task.
     *
     * This runs before the generic resume below and suppresses it: resuming would
     * re-enter the foundry round, which rebuilds and re-asks for approval. The
     * package has been ready since the moment the build parked.
     */
    const stagedDir = typeof frozen['stagedDir'] === 'string' ? frozen['stagedDir'] : '';
    const parkedTaskId = approval['task_id'] ? String(approval['task_id']) : '';
    if (stagedDir && parkedTaskId && input.publishStagedZone) {
      const zoneId = String(approval['zone_id'] ?? '');
      const slug = zoneId.startsWith('zone-ext-') ? zoneId.slice('zone-ext-'.length) : '';
      if (slug) {
        const published = await input.publishStagedZone({
          zoneId,
          zoneSlug: slug,
          stagedDir,
          title: String(frozen['displayName'] ?? slug),
          taskId: parkedTaskId,
        });
        if (published.ok) {
          await input.pool.query(
            `UPDATE tasks SET status = 'COMPLETED', completed_at = NOW() WHERE task_id = $1`,
            [parkedTaskId],
          );
          await input.pool.query(
            `UPDATE agents
                SET lifecycle_state = 'IDLE', active_task_id = NULL,
                    waiting_for_zone_id = NULL, queued_since = NULL
              WHERE active_task_id = $1`,
            [parkedTaskId],
          );
          effects.zonePublished = published.zoneId ?? zoneId;
          effects.taskResumed = parkedTaskId;
          return { ok: true, approval, effects };
        }
        // A refused publish falls through to the resume path, which retries the
        // build: the operator approved, so the work continues rather than stalling.
        effects.zonePublished = undefined;
      }
    }

    if (frozen['action'] === 'DELETE_ZONE' && typeof frozen['zoneId'] === 'string') {
      const zoneId = frozen['zoneId'];
      await input.stopZone?.(zoneId, 'STOPPED');
      await input.pool.query('DELETE FROM zones WHERE zone_id = $1', [zoneId]);
      effects.zoneDeleted = zoneId;
    }

    if (approval['task_id']) {
      const taskId = String(approval['task_id']);
      const tRes = await input.pool.query<{ assigned_agent_id: string | null }>(
        `UPDATE tasks SET status = 'QUEUED', priority = 100
          WHERE task_id = $1 AND status = 'SUSPENDED_APPROVAL'
          RETURNING assigned_agent_id`,
        [taskId],
      );
      const assignedAgentId = tRes.rows[0]?.assigned_agent_id;
      if (assignedAgentId) {
        await input.pool.query(
          `UPDATE agents SET lifecycle_state = 'DISPATCHED', wait_priority = 100, queued_since = NOW()
            WHERE agent_id = $1 AND lifecycle_state = 'SUSPENDED_APPROVAL'`,
          [assignedAgentId],
        );
        if (input.enqueueDispatch) {
          await input.enqueueDispatch({
            taskId,
            agentId: assignedAgentId,
            approvalId: input.approvalId,
          });
        }
        effects.taskResumed = taskId;
        effects.agentDispatched = assignedAgentId;
      }
    }
  }

  return { ok: true, approval, effects };
}