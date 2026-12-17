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
  /**
   * Executes a Home Assistant service call once its parked approval is granted.
   * The route that created the approval did not perform anything; without this
   * hook an owner's APPROVED verdict on a guarded service call was a no-op.
   */
  readonly executeHaServiceCall?: (input: {
    readonly domain: string;
    readonly service: string;
    readonly entityId: string;
  }) => Promise<{ ok: boolean; response?: string; error?: string; message?: string }>;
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
    /** Decision item closed because its linked approval was decided. */
    readonly decisionClosed?: string;
    /** Set when an approved HA_SERVICE_CALL really reached Home Assistant. */
    readonly haServiceCalled?: string;
    readonly haServiceCallError?: string;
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

/**
 * Re-reads the approval and, for a DELETE_ZONE, refuses when anything still refers
 * to the zone. Returns a refusal result or null to proceed.
 *
 * Every reference counted here is a real FK child of `zones` (verified against the
 * live schema): leases, tasks, agents, activation logs, schedules, perception state.
 * The original three-column check missed the last three, so the gate passed and the
 * DELETE then raised a foreign-key error.
 */
async function checkZoneDeleteDependants(
  input: DecideApprovalInput,
): Promise<DecideApprovalResult | null> {
  if (typeof input.pool.connect !== 'function') return null;
  const client = await input.pool.connect();
  try {
    const row = await client.query<{
      decision_request: string | null;
      zone_id: string | null;
      decision_kind: string | null;
    }>(
      `SELECT frozen_call_args->>'kind' AS decision_kind,
              frozen_call_args->>'decision' AS decision_request,
              zone_id
         FROM approval_requests
        WHERE approval_id = $1 AND status = 'PENDING'`,
      [input.approvalId],
    );
    const pending = row.rows[0];
    if (!pending || pending.decision_kind !== 'DELETE_ZONE' || input.decision !== 'APPROVED') {
      return null;
    }
    const zoneId = pending.zone_id;
    if (!zoneId) return null;

    const counts = await client.query<{
      leases: string;
      tasks: string;
      agents: string;
      activations: string;
      schedules: string;
      perception: string;
    }>(
      `SELECT
         (SELECT COUNT(*)::text FROM zone_leases WHERE zone_id = $1) AS leases,
         (SELECT COUNT(*)::text FROM tasks WHERE target_zone_id = $1) AS tasks,
         (SELECT COUNT(*)::text FROM agents
           WHERE home_zone_id = $1 OR current_zone_id = $1
              OR pinned_zone_id = $1 OR waiting_for_zone_id = $1) AS agents,
         (SELECT COUNT(*)::text FROM agent_activation_logs WHERE zone_id = $1) AS activations,
         (SELECT COUNT(*)::text FROM agent_schedules WHERE zone_id = $1) AS schedules,
         (SELECT COUNT(*)::text FROM perception_hot_states WHERE mapped_zone_id = $1) AS perception`,
      [zoneId],
    );
    const c = counts.rows[0];
    const blocking =
      Number(c?.leases ?? 0) +
      Number(c?.tasks ?? 0) +
      Number(c?.agents ?? 0) +
      Number(c?.activations ?? 0) +
      Number(c?.schedules ?? 0) +
      Number(c?.perception ?? 0);
    if (blocking === 0) return null;

    return {
      ok: false,
      reason:
        `cannot delete ${zoneId}: it still has ${String(c?.leases ?? '0')} lease(s), ` +
        `${String(c?.tasks ?? '0')} task(s), ${String(c?.agents ?? '0')} agent(s), ` +
        `${String(c?.activations ?? '0')} activation log(s), ` +
        `${String(c?.schedules ?? '0')} schedule(s) and ` +
        `${String(c?.perception ?? '0')} perception row(s). ` +
        'The zone was left running and the approval is still pending.',
      effects: {},
    };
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
  /*
   * The DELETE_ZONE dependant check runs BEFORE the decision is written.
   *
   * It used to run after: the UPDATE set the row to APPROVED, the check found
   * dependants, and the branch returned `{ok:false}` — which `runInTx` commits. The
   * caller answered 404, the approval was already approved, the task stayed
   * SUSPENDED_APPROVAL forever, and a retry answered "already decided". Checking
   * first leaves the approval PENDING, which is what makes a retry possible.
   */
  const preDependants = await checkZoneDeleteDependants(input);
  if (preDependants) return preDependants;

  const outcome = await runInTx(input, async (tx) => {

  /*
   * An expired approval cannot be decided.
   *
   * `expires_at IS NULL` is the old behaviour (no deadline), so this only rejects a
   * row that carries an explicit window that has already closed — the "midnight card
   * opened at 08:10" case. It returns the refusal rather than throwing so the console
   * can say exactly why, and the row is left PENDING for the owner to re-request.
   */
  const res = await tx.query<Record<string, unknown>>(
    `UPDATE approval_requests
        SET status = $2, decided_by = $3, decided_at = NOW()
      WHERE approval_id = $1 AND status = 'PENDING'
        AND (expires_at IS NULL OR expires_at > NOW())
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
    decisionClosed?: string;
    haServiceCalled?: string;
    haServiceCallError?: string;
  } = {};

  /*
   * Close the long-lived decision item whose approval just got a verdict.
   *
   * checkAndOpen moved the item to APPROVAL_PENDING and pointed approval_id at
   * this row, but nothing on the approval side ever moved it back: after the
   * owner approved or rejected, the item stayed APPROVAL_PENDING and kept
   * appearing as an open decision forever. Both verdicts close it here, inside
   * the same transaction as the approval update.
   */
  const closedDecision = await tx.query<{ decision_id: string }>(
    `UPDATE decision_items
        SET status = 'CLOSED',
            source_ref = source_ref || jsonb_build_object(
              'approvalDecision', $2::text,
              'closedBy', 'approval-decision',
              'closedAt', NOW()::text
            ),
            revision = revision + 1,
            updated_at = NOW()
      WHERE approval_id = $1 AND status = 'APPROVAL_PENDING'
      RETURNING decision_id`,
    [input.approvalId, input.decision],
  );
  if (closedDecision.rows[0]) effects.decisionClosed = closedDecision.rows[0].decision_id;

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

    if (
      frozen['action'] === 'HA_SERVICE_CALL' &&
      typeof frozen['domain'] === 'string' &&
      typeof frozen['service'] === 'string' &&
      typeof frozen['entityId'] === 'string' &&
      input.executeHaServiceCall
    ) {
      const call: { ok: boolean; response?: string; error?: string; message?: string } = await input
        .executeHaServiceCall({
          domain: frozen['domain'],
          service: frozen['service'],
          entityId: frozen['entityId'],
        })
        .catch((err: unknown) => ({
          ok: false,
          error: 'HA_CALL_EXCEPTION',
          message: err instanceof Error ? err.message : String(err),
        }));
      if (call.ok) {
        effects.haServiceCalled = `${frozen['domain']}.${frozen['service']}:${frozen['entityId']}`;
      } else {
        effects.haServiceCallError = `${call.error ?? 'HA_CALL_FAILED'}${
          call.message ? ': ' + call.message : ''
        }`.slice(0, 400);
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