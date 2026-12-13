/**
 * Quota and parking tools, split out of the dispatcher.
 *
 * They live here because both are multi-statement sequences (check the ceiling,
 * draw from the pool, wake the suspended, then report) and the dispatcher has to
 * stay under the 800-line rail.
 */
import { getOwnerDateString } from '@ai-town/model-router';
import { verifyInspectionEvidence } from '@ai-town/zone-gateway';
import type { Pool } from 'pg';


import {
  claimReserveGrant,
  debitReservePool,
  parkTaskOnAsyncJob,
  raiseTaskBudget,
  resumeAgent,
  suspendedAgentIds,
  topupZoneQuota,
} from './tool-repo-quota.js';

/**
 * Claims a reserve grant, debits the pool and raises the zone ceiling atomically.
 *
 * Returns the pool's remaining tokens on success. A refusal leaves every one of the
 * three writes untouched.
 */
async function grantReserveAtomically(
  pool: Pool,
  input: { taskId: string; zoneId: string; extraTokens: number; ledgerDate: string },
): Promise<{ ok: true; remaining: number } | { ok: false; reason: string }> {
  if (typeof pool.connect !== 'function') {
    // Test pools have no transaction support; preserve the old sequential behaviour.
    const granted = await claimReserveGrant(pool, input.taskId);
    if (!granted) return { ok: false, reason: `reserve grants exhausted for task ${input.taskId} (max 2)` };
    const draw = await debitReservePool(pool, input.extraTokens, input.ledgerDate);
    if (!draw.ok) return { ok: false, reason: `${draw.reason} (remaining ${String(draw.remaining)} tokens)` };
    await topupZoneQuota(pool, input.zoneId, input.extraTokens, input.ledgerDate);
    return { ok: true, remaining: draw.remaining };
  }

  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const draw = await debitReservePool(client as unknown as Pool, input.extraTokens, input.ledgerDate);
    if (!draw.ok) {
      await client.query('ROLLBACK');
      return { ok: false, reason: `${draw.reason} (remaining ${String(draw.remaining)} tokens)` };
    }
    const granted = await claimReserveGrant(client as unknown as Pool, input.taskId);
    if (!granted) {
      await client.query('ROLLBACK');
      return { ok: false, reason: `reserve grants exhausted for task ${input.taskId} (max 2)` };
    }
    await topupZoneQuota(client as unknown as Pool, input.zoneId, input.extraTokens, input.ledgerDate);
    await client.query('COMMIT');
    return { ok: true, remaining: draw.remaining };
  } catch (err) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw err;
  } finally {
    client.release();
  }
}


export interface QuotaToolResult {
  content: string;
  productive: boolean;
  /** Same union the dispatcher's `OrbType` uses; kept literal so this module
   * does not have to import the dispatcher it is called from. */
  orbType?: 'TOOL_CALL' | 'INSPECTION' | 'PLAYBOOK' | 'DEPOT' | 'PERCEPTION';
  suspendTask?: boolean;
  parkedAsync?: boolean;
}

export interface QuotaToolDeps {
  readonly pool: Pool;
  /**
   * The owner's timezone, read per call.
   *
   * The quota day boundary is the owner's, not the server's: at 02:00 in
   * Shanghai the UTC date is still yesterday and the row for "today" would not
   * exist yet.
   */
  readonly getOwnerTimezone?: () => Promise<string>;
  /**
   * Seeds the mayor's reserve pool for the day and reports its size.
   *
   * Normally funded when the owner opens the quota board; calling it here means
   * a grant that arrives before that still finds a row to draw on.
   */
  readonly reservePool?: (ownerTimezone: string) => Promise<{ reserveLimitTokens: number }>;
  /**
   * Secret used to verify the inspection receipt a grant must carry.
   *
   * Spec §8.3 #2 makes a reserve grant a *decision*: a supervisor inspects the
   * task and authorises more budget. The receipt is the same HMAC the reviewer
   * signs, so a grant without one is an agent raising its own ceiling. Absent
   * secret disables the check for a host that has not configured one, and the
   * grant then says so in its result rather than pretending it was verified.
   */
  readonly hmacSecret?: string;
}

/**
 * Tops up a zone from the mayor's reserve pool.
 *
 * The declared schema is `{scopeType, scopeId, topupTokens}` while the handler
 * only read `{zoneId, extraTokens}`, so a model calling it as documented was
 * always rejected. The two reserve grants a task may spend (spec §5.3) were
 * never counted either, which made the ceiling advisory.
 *
 * Since then: the grant also raises the *task's* own limit, because a task parked
 * on its personal budget is not helped by a bigger zone ledger — it fails the same
 * comparison on the next hop. And it requires an inspection receipt when the host
 * has a signing secret, because "a supervisor checked and approved this" is what
 * distinguishes reserve budget from an agent extending its own allowance.
 */
/**
 * Which task the grant funds.
 *
 * Defaults to the caller's own task (a worker topping itself up after an
 * inspection) and is named explicitly when a supervisor grants for a parked worker.
 * Before this parameter existed the grant always applied to `agent.taskId`, so a
 * supervisor's approval verified the receipt against the *inspection* task, spent
 * one of the inspection's two limited grants, and raised the inspection's budget —
 * the worker stayed parked no matter what was approved.
 */
function targetTaskIdOf(args: Record<string, unknown>, agent: { taskId: string }): string {
  const named = String(args['targetTaskId'] ?? args['taskId'] ?? '').trim();
  return named.length > 0 ? named : agent.taskId;
}

export async function grantReserveQuotaTool(
  deps: QuotaToolDeps,
  args: Record<string, unknown>,
  agent: { taskId: string },
): Promise<QuotaToolResult> {
  const scopeType = String(args['scopeType'] ?? 'ZONE').toUpperCase();
  const targetTaskId = targetTaskIdOf(args, agent);
  const zoneId = String(args['scopeId'] ?? args['zoneId'] ?? '');
  const extraTokens = Number(args['topupTokens'] ?? args['extraTokens'] ?? 0);
  if (scopeType !== 'ZONE') {
    return {
      content: `ERROR: unsupported scopeType ${scopeType}; only ZONE can be topped up`,
      productive: false,
    };
  }
  if (!zoneId || extraTokens <= 0) {
    return { content: 'ERROR: scopeId and positive topupTokens are required', productive: false };
  }

  /*
   * The receipt, when the host signs evidence.
   *
   * Checked before the grant row is touched, so a refused grant does not spend one
   * of the task's two allowances. The binding is the same one `reviewer-runner`
   * signs: taskId|reviewer|zone|stepSeq|ts, so a receipt issued for another task or
   * another zone cannot be replayed here.
   */
  let receiptNote = '';
  if (deps.hmacSecret) {
    const evidenceRef = String(args['evidenceRef'] ?? '').trim();
    if (!evidenceRef) {
      return {
        content:
          'ERROR: evidenceRef is required for a reserve grant; a supervisor must inspect the task first',
        productive: false,
      };
    }
    const verified = verifyInspectionEvidence(deps.hmacSecret, evidenceRef, {
      // The receipt is issued for the task being funded, which may be a parked
      // worker's task rather than the inspector's own.
      taskId: targetTaskId,
      // The grant is authorised by a supervisor, and the receipt names who did it.
      reviewerAgentId: String(args['approverAgentId'] ?? 'mayor'),
      zoneId,
      stepSeq: Number(args['stepSeq'] ?? 0),
    });
    if (!verified.valid) {
      return {
        content: `ERROR: evidenceRef rejected (${verified.reason ?? 'invalid'}); nothing was granted`,
        productive: false,
      };
    }
    receiptNote = '; receipt verified';
  } else {
    receiptNote = '; receipt NOT checked (no signing secret configured)';
  }

  const timezone = (await deps.getOwnerTimezone?.()) ?? 'Asia/Shanghai';
  const ledgerDate = getOwnerDateString(timezone);

  if (deps.reservePool) {
    await deps.reservePool(timezone).catch(() => undefined);
  }

  /*
   * Claim, debit and top-up are one transaction, and the claim goes LAST.
   *
   * The old order claimed a grant first: an insufficient pool then answered
   * "nothing was granted" while one of the task's two grants was already spent, and a
   * failure between debit and top-up charged the pool with no ceiling movement.
   */
  const grant = await grantReserveAtomically(deps.pool, {
    taskId: targetTaskId,
    zoneId,
    extraTokens,
    ledgerDate,
  });
  if (!grant.ok) {
    return { content: `ERROR: ${grant.reason}; nothing was granted`, productive: false };
  }
  const draw = { remaining: grant.remaining };

  /*
   * The task's own ceiling moves with the grant. Without this the task stayed over
   * its personal limit and re-parked on the next dispatch: the zone ledger was
   * bigger, the comparison it failed was unchanged.
   */
  const raised = await raiseTaskBudget(deps.pool, targetTaskId, extraTokens).catch(() => null);
  const budgetNote = raised
    ? `; task budget now ${String(raised.virtualTokenLimit)} (spent ${String(raised.tokensConsumed)})`
    : '; task budget unchanged (task closed or missing)';

  /*
   * Resume the funded task itself. Waking every suspended agent instead — the old
   * behaviour — resumed work nobody had granted budget for, while the one task that
   * *had* been funded stayed parked if it was not the caller's own.
   */
  const woken = await enqueueGrantedTask(deps.pool, targetTaskId).catch(() => false);
  const suspended = woken ? [] : await suspendedAgentIds(deps.pool);
  for (const agentId of suspended) {
    await resumeAgent(deps.pool, agentId);
  }

  return {
    content:
      `granted ${extraTokens} tokens to ${zoneId}${budgetNote}${receiptNote}; ` +
      (woken
        ? `parked task ${targetTaskId} re-queued`
        : `${String(suspended.length)} suspended agent(s) resumed`) +
      `; reserve remaining ${draw.remaining}`,
    orbType: 'TOOL_CALL',
    productive: true,
  };
}

/**
 * Re-queues a task whose budget was just raised, and queues its dispatch.
 *
 * Returning true tells the caller not to fall back to waking every suspended agent:
 * the funded task is on its way back, and waking others spends budget nobody
 * granted. Only a task that is actually parked is moved.
 */
async function enqueueGrantedTask(pool: Pool, taskId: string): Promise<boolean> {
  /*
   * One statement: the event is inserted from the rows the UPDATE returns.
   *
   * Split into two statements, a failure between them left a QUEUED task with no
   * dispatch — the exact shape the sweeps exist to catch. Recovery is not prevention,
   * and this is cheap to make atomic.
   */
  const moved = await pool.query<{ task_id: string }>(
    `WITH resumed AS (
       UPDATE tasks SET status = 'QUEUED'
        WHERE task_id = $1 AND status = 'SUSPENDED_QUOTA'
        RETURNING task_id, target_zone_id, assigned_agent_id
     ), queued AS (
       INSERT INTO event_queue (event_type, target_agent_id, priority, payload_json)
       SELECT 'TASK_DISPATCH', resumed.assigned_agent_id, 95,
              jsonb_build_object(
                'taskId', resumed.task_id,
                'targetZoneId', resumed.target_zone_id,
                'fromReserveGrant', TRUE
              )
         FROM resumed
       RETURNING 1
     )
     SELECT task_id FROM resumed`,
    [taskId],
  );
  return (moved.rowCount ?? 0) > 0;
}

/**
 * Parks the task behind a long-running background job (spec §2.3 / §10.4).
 *
 * `WAITING_ASYNC` releases the interaction slot without waiting for a person:
 * the job handle is recorded, the agent sleeps at zero token cost, and
 * `ZONE_JOB_FINISHED` wakes it. The tool was declared and routed but had no
 * handler, so the only way into that state was not reachable.
 */
export async function registerAsyncJobTool(
  deps: { readonly pool: Pool },
  args: Record<string, unknown>,
  agent: { agentId: string; taskId: string },
): Promise<QuotaToolResult> {
  const jobRef = String(args['jobRef'] ?? '').trim();
  if (!jobRef) {
    return { content: 'ERROR: jobRef is required', productive: false };
  }

  /*
   * A task cannot wait for itself.
   *
   * Nothing checked this, and one agent passed its own id: `e1048e48` ended up with
   * `pending_async_job_ref = e1048e48`, so the orphan sweep looked up the referenced
   * task, found it not terminal (it cannot be — it is the task waiting), and skipped it
   * forever. Both spellings are refused because either one parks the task identically.
   */
  if (jobRef === agent.taskId || jobRef === `heal-l3-repair:${agent.taskId}`) {
    return {
      content:
        `ERROR: jobRef ${jobRef} names this task itself; a task cannot wait for its own ` +
        'completion. Pass the id of the job or child task you actually depend on.',
      productive: false,
    };
  }

  await parkTaskOnAsyncJob(deps.pool, agent.taskId, agent.agentId, jobRef);

  return {
    content: `task parked on background job ${jobRef}; ZONE_JOB_FINISHED will wake it`,
    orbType: 'TOOL_CALL',
    suspendTask: true,
    parkedAsync: true,
    productive: true,
  };
}