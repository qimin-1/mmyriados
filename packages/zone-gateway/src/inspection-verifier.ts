import type { AgentRole } from '@ai-town/shared-types';
import { signInspectionEvidence, verifyInspectionEvidence } from './evidence-hmac.js';
import type { DbPoolLike } from './gateway-guards.js';
import { assertCanAccessPlane, GatewayForbiddenError } from './rbac-policy.js';

export async function recordInspectionProbeTx(input: {
  pool: DbPoolLike;
  hmacSecret: string;
  taskId: string;
  reviewerAgentId: string;
  zoneId: string;
  stepSeq: number;
  probeType: 'inspect_workspace_diff' | 'inspect_state_probe' | 'inspect_terminal_tail';
  ts?: number;
}): Promise<{ evidenceRef: string; ts: number }> {
  const agentRes = await input.pool.query(
    `SELECT role, home_zone_id FROM agents WHERE agent_id = $1`,
    [input.reviewerAgentId],
  );
  if (agentRes.rows.length === 0) {
    throw new Error(`Reviewer agent not found: ${input.reviewerAgentId}`);
  }
  const role = agentRes.rows[0]!['role'] as AgentRole;
  const homeZoneId = agentRes.rows[0]!['home_zone_id'] as string;
  assertCanAccessPlane(role, 'INSPECTION', homeZoneId, input.zoneId);

  const signed = signInspectionEvidence(input.hmacSecret, {
    taskId: input.taskId,
    reviewerAgentId: input.reviewerAgentId,
    zoneId: input.zoneId,
    stepSeq: input.stepSeq,
    ts: input.ts,
  });

  const meta = {
    evidence_ref: signed.evidenceRef,
    probe_type: input.probeType,
    reviewer_agent_id: input.reviewerAgentId,
    zone_id: input.zoneId,
    step_seq: input.stepSeq,
    ts: signed.ts,
  };

  await input.pool.query(
    `UPDATE tasks
     SET inspection_evidence = COALESCE(inspection_evidence, '[]'::jsonb) || $2::jsonb
     WHERE task_id = $1`,
    [input.taskId, JSON.stringify([meta])],
  );

  return { evidenceRef: signed.evidenceRef, ts: signed.ts };
}

export async function approveOrRejectTaskTx(input: {
  pool: DbPoolLike;
  hmacSecret: string;
  maxManagerReworks: number;
  taskId: string;
  reviewerAgentId: string;
  verdict: 'APPROVE' | 'REJECT';
  evidenceRef: string;
  feedback?: string;
}): Promise<{ status: string; reworkCount: number; circuitBreakerTriggered: boolean }> {
  const client = await input.pool.connect();

  try {
    await client.query('BEGIN');

    const agentRes = await client.query(
      `SELECT role, home_zone_id FROM agents WHERE agent_id = $1`,
      [input.reviewerAgentId],
    );
    if (agentRes.rows.length === 0) {
      throw new Error(`Reviewer agent not found: ${input.reviewerAgentId}`);
    }
    const role = agentRes.rows[0]!['role'] as AgentRole;
    const homeZoneId = agentRes.rows[0]!['home_zone_id'] as string;

    const taskRes = await client.query(
      `SELECT task_id, target_zone_id, rework_count, inspection_evidence
       FROM tasks WHERE task_id = $1 FOR UPDATE`,
      [input.taskId],
    );
    if (taskRes.rows.length === 0) {
      throw new Error(`Task not found: ${input.taskId}`);
    }
    const task = taskRes.rows[0]!;
    const targetZoneId = String(task['target_zone_id']);

    assertCanAccessPlane(role, 'INSPECTION', homeZoneId, targetZoneId);

    const rawEvidence = task['inspection_evidence'];
    const entries = Array.isArray(rawEvidence)
      ? (rawEvidence as Array<Record<string, unknown>>)
      : [];
    const matched = entries.find(
      (e) =>
        e['evidence_ref'] === input.evidenceRef &&
        e['reviewer_agent_id'] === input.reviewerAgentId,
    );
    if (!matched) {
      throw new GatewayForbiddenError(
        `Inspection evidence "${input.evidenceRef}" not found in tasks.inspection_evidence for reviewer ${input.reviewerAgentId}`,
      );
    }

    const verifyRes = verifyInspectionEvidence(input.hmacSecret, input.evidenceRef, {
      taskId: input.taskId,
      reviewerAgentId: input.reviewerAgentId,
      zoneId: targetZoneId,
      stepSeq: Number(matched['step_seq']),
    });
    if (!verifyRes.valid) {
      throw new GatewayForbiddenError(
        `Forged or invalid inspection evidence HMAC (${verifyRes.reason ?? 'INVALID'})`,
      );
    }

    const currentRework = Number(task['rework_count'] ?? 0);
    if (input.verdict === 'APPROVE') {
      await client.query(
        `UPDATE tasks SET status = 'COMPLETED', completed_at = NOW() WHERE task_id = $1`,
        [input.taskId],
      );
      await client.query('COMMIT');
      return { status: 'COMPLETED', reworkCount: currentRework, circuitBreakerTriggered: false };
    }

    const nextRework = currentRework + 1;
    const circuitBreakerTriggered = nextRework >= input.maxManagerReworks;
    const nextStatus = circuitBreakerTriggered ? 'FAILED_ESCALATED' : 'REJECTED_REWORK';

    await client.query(
      `UPDATE tasks SET status = $2, rework_count = $3 WHERE task_id = $1`,
      [input.taskId, nextStatus, nextRework],
    );

    await client.query('COMMIT');
    return { status: nextStatus, reworkCount: nextRework, circuitBreakerTriggered };
  } catch (err) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw err;
  } finally {
    client.release?.();
  }
}
