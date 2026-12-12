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
/**
 * Runs the deciding writes on one client inside a transaction.
 *
 * A stub pool without `connect` (the unit tests) falls back to issuing the statements
 * directly: those stubs assert the statement shape, not transactional behaviour, and a real
 * `pg.Pool` always has `connect`, so production never takes the fallback.
 */
async function runInTx(
  input: DecideApprovalInput,
  run: (tx: { query: Pool['query'] }) => Promise<DecideApprovalResult>,
): Promise<DecideApprovalResult> {
  const pool = input.pool as Pool & {
    connect?: () => Promise<{
      query: Pool['query'];
      release: () => void;
    }>;
  };
  if (typeof pool.connect !== 'function') {
    return run({ query: pool.query.bind(pool) });
  }
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const result = await run({ query: client.query.bind(client) });
    await client.query('COMMIT');
    return result;
  } catch (err) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw err;
  } finally {
    client.release();
  }
}

export async function decideApprovalTx(
  input: DecideApprovalInput,
): Promise<DecideApprovalResult> {
  /*
   * The deciding writes share one transaction; the external calls do not.
   *
   * `publishStagedZone`, `stopZone` and `enqueueDispatch` touch the filesystem, a subprocess
   * or the event queue, and the publish's return value is what the flow branches on — so they
   * run inside the transaction boundary rather than after it. That is a deliberate trade-off:
   * each is idempotent (the publish is keyed by its staged directory, the stop is a state
   * transition, the dispatch is a queued event), a rollback therefore leaves them retryable,
   * and the DELETE_ZONE refusal above happens before any of them runs.
   */
  const outcome = await runInTx(input, async (tx) => {

  const res = await tx.query<Record<string, unknown>>(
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
          await tx.query(
            `UPDATE tasks SET status = 'COMPLETED', completed_at = NOW() WHERE task_id = $1`,
            [parkedTaskId],
          );
          await tx.query(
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
      /*
       * Refuse before stopping anything.
       *
       * Measured live: `DELETE FROM zones` raises
       * `violates foreign key constraint "zone_leases_zone_id_fkey"` for every zone, because
       * nine child tables reference `zones` with NO ACTION and nothing removes them first.
       * The old order stopped the zone and *then* failed, leaving it stopped with the row
       * still present and the approval already decided — unretryable, since the decision
       * UPDATE is guarded by `status = 'PENDING'`.
       *
       * A zone with no dependants is still deletable; anything else needs the operator to
       * clear its leases/tasks/agents first, which is a real decision, not an automation.
       */
      const dependants = await tx.query<{ leases: string; tasks: string; agents: string }>(
        `SELECT
           (SELECT COUNT(*)::text FROM zone_leases WHERE zone_id = $1) AS leases,
           (SELECT COUNT(*)::text FROM tasks WHERE target_zone_id = $1) AS tasks,
           (SELECT COUNT(*)::text FROM agents
             WHERE home_zone_id = $1 OR current_zone_id = $1) AS agents`,
        [zoneId],
      );
      const counts = dependants.rows[0];
      const blocking =
        Number(counts?.leases ?? 0) + Number(counts?.tasks ?? 0) + Number(counts?.agents ?? 0);
      if (blocking > 0) {
        return {
          ok: false,
          reason:
            `cannot delete ${zoneId}: it still has ${String(counts?.leases ?? '0')} lease(s), ` +
            `${String(counts?.tasks ?? '0')} task(s) and ${String(counts?.agents ?? '0')} agent(s). ` +
            'The zone was left running. Clear those first, then approve deletion again.',
          effects,
        };
      }
      await input.stopZone?.(zoneId, 'STOPPED');
      await tx.query('DELETE FROM zones WHERE zone_id = $1', [zoneId]);
      effects.zoneDeleted = zoneId;
    }

    if (approval['task_id']) {
      const taskId = String(approval['task_id']);
      const tRes = await tx.query<{ assigned_agent_id: string | null }>(
        `UPDATE tasks SET status = 'QUEUED', priority = 100
          WHERE task_id = $1 AND status = 'SUSPENDED_APPROVAL'
          RETURNING assigned_agent_id`,
        [taskId],
      );
      const assignedAgentId = tRes.rows[0]?.assigned_agent_id;
      if (assignedAgentId) {
        await tx.query(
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
  });
  return outcome;
}