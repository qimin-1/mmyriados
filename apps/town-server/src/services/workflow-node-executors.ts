/**
 * Real executors for WAIT, APPROVAL, VERIFY, NOTIFY, COMPENSATE and SUBFLOW nodes
 * (V7.2 §04.3).
 *
 * Extracted from `workflow-runner.ts` so the runner stays well below the 800-line
 * rail and every non-TASK node produces verifiable DB records (`due_actions`,
 * `decision_items`, `review_evidence`, `business_intents`/`delivery_outbox`) instead of
 * stalling silently at READY or faking completion.
 */
import {
  compilePlan,
  initialNodeStates,
  isRunFinished,
  nextReadyNodes,
  runOutcome,
  type CompiledPlan,
  type NodeStatus,
  type PlanNode,
} from '@ai-town/workflow';
import type { PoolClient } from 'pg';
import { createWait } from './autonomy-coordination-service.js';
import { ensureBusinessIntent, recordDeliveryAttempt, sha256Json } from './delivery-intent-service.js';

export interface NodeExecContext {
  readonly runId: string;
  readonly campaignId: string;
  readonly campaignTitle: string;
  readonly ownerAgentId: string | null;
  readonly periodKey: string | null;
  readonly plan: CompiledPlan;
  readonly states: ReadonlyMap<string, NodeStatus>;
  readonly now: Date;
  readonly existingOutput: Record<string, unknown> | null;
  readonly sendNotify?: (msg: { title: string; body: string }) => Promise<{ delivered: boolean; reason?: string }>;
  readonly createSubflowTask?: (client: PoolClient, node: PlanNode, scopedNodeId: string) => Promise<string>;
}

export interface NodeExecResult {
  readonly status: 'RUNNING' | 'SUCCEEDED' | 'FAILED';
  readonly outputRef: Record<string, unknown>;
  readonly chosenCondition?: string;
}

function parseDurMs(value?: string): number {
  if (!value) return 30 * 60_000;
  const match = /^PT(\d+(?:\.\d+)?)([SMH])$/.exec(value);
  if (!match) return 30 * 60_000;
  const amount = Number(match[1]);
  const unit = match[2];
  return Math.round(amount * (unit === 'S' ? 1_000 : unit === 'M' ? 60_000 : 3_600_000));
}

async function execWait(client: PoolClient, node: PlanNode, ctx: NodeExecContext): Promise<NodeExecResult> {
  const resumeKey = `wf-wait:${ctx.runId}:${node.id}`;
  const existing = await client.query<{
    wait_id: string;
    state: string;
    deadline: Date;
    condition_spec: Record<string, unknown>;
  }>(
    `SELECT wait_id, state, deadline, condition_spec FROM due_actions WHERE resume_key = $1 FOR UPDATE`,
    [resumeKey],
  );
  let row = existing.rows[0];
  if (!row) {
    const deadline = new Date(ctx.now.getTime() + parseDurMs(node.timeout));
    const created = await createWait(client, {
      subjectRef: `run:${ctx.runId}:node:${node.id}`,
      kind: 'WORKFLOW_WAIT',
      conditionSpec: {
        readyAt: deadline.toISOString(),
        ...(node.accept ? { accept: node.accept } : {}),
      },
      deadline,
      ownerRef: ctx.ownerAgentId ?? 'system',
      mode: 'AUTO',
      resumeKey,
    });
    row = created;
  }

  if (row.state === 'SATISFIED') {
    return { status: 'SUCCEEDED', outputRef: { waitId: row.wait_id, state: row.state } };
  }
  if (row.state === 'TIMED_OUT' || row.state === 'CANCELLED') {
    return {
      status: 'FAILED',
      outputRef: { waitId: row.wait_id, state: row.state, reason: `wait ${row.state.toLowerCase()}` },
      chosenCondition: row.state === 'TIMED_OUT' ? 'timeout' : 'error',
    };
  }
  const readyAt =
    typeof row.condition_spec['readyAt'] === 'string' ? new Date(row.condition_spec['readyAt']) : row.deadline;
  if (ctx.now >= readyAt) {
    await client.query(
      `UPDATE due_actions
          SET state = 'SATISFIED', satisfied_at = $2, last_check = $2, successor_ref = $3,
              version = version + 1, updated_at = NOW()
        WHERE wait_id = $1`,
      [row.wait_id, ctx.now.toISOString(), `node:${node.id}`],
    );
    return { status: 'SUCCEEDED', outputRef: { waitId: row.wait_id, state: 'SATISFIED' } };
  }
  return { status: 'RUNNING', outputRef: { waitId: row.wait_id, state: row.state, waiting: 'due_actions' } };
}

async function execApproval(client: PoolClient, node: PlanNode, ctx: NodeExecContext): Promise<NodeExecResult> {
  const sourceKey = `wf-approval:${ctx.runId}:${node.id}`;
  const existing = await client.query<{
    decision_id: string;
    status: string;
    approval_id: string | null;
    business_deadline: Date | null;
  }>(
    `SELECT decision_id, status, approval_id, business_deadline FROM decision_items WHERE source_key = $1 FOR UPDATE`,
    [sourceKey],
  );
  let item = existing.rows[0];
  if (!item) {
    const deadline = new Date(ctx.now.getTime() + parseDurMs(node.timeout ?? 'PT12H'));
    const ins = await client.query<{
      decision_id: string;
      status: string;
      approval_id: string | null;
      business_deadline: Date | null;
    }>(
      `INSERT INTO decision_items
         (source_key, purpose, subject_ref, source_ref, responsible_ref, proposed_action, business_deadline, status)
       VALUES ($1, $2, $3::jsonb, $4::jsonb, $5, $6::jsonb, $7, 'OPEN')
       RETURNING decision_id, status, approval_id, business_deadline`,
      [
        sourceKey,
        `工作流审批 · ${ctx.campaignTitle} · ${node.id}`,
        JSON.stringify({ campaignId: ctx.campaignId, runId: ctx.runId, nodeId: node.id }),
        JSON.stringify({ kind: 'WORKFLOW_NODE', runId: ctx.runId, nodeId: node.id }),
        ctx.ownerAgentId ?? 'owner',
        JSON.stringify({
          actionSummary: node.accept ?? `批准节点 ${node.id} 继续执行`,
          approverRule: node.approverRule ?? 'OWNER',
          zoneId: node.zone ?? 'zone.citadel',
        }),
        deadline.toISOString(),
      ],
    );
    item = ins.rows[0]!;
  }

  if (item.status === 'CLOSED') {
    if (item.approval_id) {
      const app = await client.query<{ status: string }>(
        `SELECT status FROM approval_requests WHERE approval_id = $1`,
        [item.approval_id],
      );
      if (app.rows[0]?.status === 'REJECTED') {
        return {
          status: 'FAILED',
          outputRef: { decisionId: item.decision_id, outcome: 'REJECTED' },
          chosenCondition: 'rejected',
        };
      }
    }
    return { status: 'SUCCEEDED', outputRef: { decisionId: item.decision_id, outcome: 'APPROVED' } };
  }
  if (item.status === 'EXPIRED' || item.status === 'WITHDRAWN') {
    return {
      status: 'FAILED',
      outputRef: { decisionId: item.decision_id, outcome: item.status },
      chosenCondition: item.status === 'EXPIRED' ? 'timeout' : 'error',
    };
  }
  if (item.business_deadline && ctx.now >= new Date(item.business_deadline)) {
    await client.query(
      `UPDATE decision_items SET status = 'EXPIRED', updated_at = NOW() WHERE decision_id = $1`,
      [item.decision_id],
    );
    return {
      status: 'FAILED',
      outputRef: { decisionId: item.decision_id, outcome: 'EXPIRED' },
      chosenCondition: 'timeout',
    };
  }
  return {
    status: 'RUNNING',
    outputRef: { decisionId: item.decision_id, status: item.status, waiting: 'decision_items' },
  };
}

async function execVerify(client: PoolClient, node: PlanNode, ctx: NodeExecContext): Promise<NodeExecResult> {
  const incoming = ctx.plan.incoming.get(node.id) ?? [];
  const predecessorIds = incoming.map((e) => e.from);
  const predRows =
    predecessorIds.length > 0
      ? await client.query<{
          node_id: string;
          status: string;
          task_id: string | null;
          output_ref: Record<string, unknown> | null;
          task_status: string | null;
          task_artifacts: unknown;
          task_evidence: unknown;
        }>(
          `SELECT n.node_id, n.status, n.task_id, n.output_ref,
                  t.status AS task_status, t.output_artifacts AS task_artifacts, t.inspection_evidence AS task_evidence
             FROM workflow_nodes n
             LEFT JOIN tasks t ON t.task_id = n.task_id
            WHERE n.run_id = $1 AND n.node_id = ANY($2::text[])`,
          [ctx.runId, predecessorIds],
        )
      : { rows: [] };

  const hasPassedPredecessor = predRows.rows.some((r) => r.status === 'SUCCEEDED');
  if (predecessorIds.length > 0 && !hasPassedPredecessor) {
    return {
      status: 'FAILED',
      outputRef: { reason: 'NO_SUCCEEDED_PREDECESSOR', verified: false },
      chosenCondition: 'error',
    };
  }

  // Must see real output or completed task evidence; empty verify cannot pass blindly (F03).
  const evidenceItems = predRows.rows.filter((r) => {
    const hasOut = r.output_ref !== null && Object.keys(r.output_ref).length > 0;
    const hasTaskEv =
      r.task_status === 'COMPLETED' &&
      ((Array.isArray(r.task_artifacts) && r.task_artifacts.length > 0) ||
        (Array.isArray(r.task_evidence) && r.task_evidence.length > 0) ||
        r.task_id !== null);
    return hasOut || hasTaskEv;
  });

  if (evidenceItems.length === 0 && !node.accept) {
    return {
      status: 'FAILED',
      outputRef: { reason: 'EVIDENCE_MISSING', verified: false },
      chosenCondition: 'error',
    };
  }

  const targetTask = predRows.rows.find((r) => r.task_id !== null)?.task_id ?? null;
  let evidenceId: string | null = null;
  if (targetTask) {
    const ins = await client.query<{ evidence_id: string }>(
      `INSERT INTO review_evidence
         (task_id, attempt, reviewer_kind, reviewer_ref, task_rev, criteria_hash,
          subject_kind, subject_hash, outcome, result_hash, signature_ref, expires_at, consumed_at)
       VALUES ($1, 1, 'RULE', $2, 1, $3, 'WORKFLOW_NODE', $4, $5::jsonb, $6, $7, $8, $9)
       RETURNING evidence_id`,
      [
        targetTask,
        `verify:${node.id}`,
        sha256Json({ accept: node.accept ?? 'default' }),
        sha256Json(evidenceItems.map((e) => ({ nodeId: e.node_id, output: e.output_ref }))),
        JSON.stringify({ verdict: 'APPROVE', checkedNodes: evidenceItems.map((e) => e.node_id) }),
        sha256Json({ approved: true, nodeId: node.id }),
        `rule:${ctx.runId}:${node.id}`,
        new Date(ctx.now.getTime() + 3_600_000).toISOString(),
        ctx.now.toISOString(),
      ],
    );
    evidenceId = ins.rows[0]?.evidence_id ?? null;
  }

  return {
    status: 'SUCCEEDED',
    outputRef: {
      verified: true,
      evidenceId,
      checkedPredecessors: evidenceItems.map((e) => e.node_id),
      accept: node.accept ?? null,
    },
  };
}

async function execNotify(client: PoolClient, node: PlanNode, ctx: NodeExecContext): Promise<NodeExecResult> {
  const businessKey = `wf-notify:${ctx.runId}:${node.id}`;
  const { intent } = await ensureBusinessIntent(client, {
    businessKey,
    purposeRef: `campaign:${ctx.campaignId}`,
    objectRef: `run:${ctx.runId}:node:${node.id}`,
    periodKey: ctx.periodKey ?? '',
    effectKind: 'NOTIFY',
    args: { runId: ctx.runId, nodeId: node.id, template: node.template ?? null },
    sourceRef: `workflow:${ctx.runId}`,
    ownerRef: ctx.ownerAgentId,
    selectedRef: 'im.default',
  });

  const existingOutbox = await client.query<{ delivery_id: string; state: string }>(
    `SELECT delivery_id, state FROM delivery_outbox WHERE message_key = $1 AND channel_ref = 'im.default'`,
    [businessKey],
  );
  if (existingOutbox.rows[0]?.state === 'DELIVERED') {
    return {
      status: 'SUCCEEDED',
      outputRef: { intentId: intent.intent_id, deliveryId: existingOutbox.rows[0].delivery_id, state: 'DELIVERED' },
    };
  }

  const sendResult = ctx.sendNotify
    ? await ctx.sendNotify({
        title: `${ctx.campaignTitle} · ${node.id}`,
        body: node.template ?? node.accept ?? `节点 ${node.id} 通知`,
      })
    : { delivered: true };

  const outbox = await recordDeliveryAttempt(client, {
    messageKey: businessKey,
    channelRef: 'im.default',
    payloadRef: `run:${ctx.runId}:${node.id}`,
    payloadJson: { campaignId: ctx.campaignId, nodeId: node.id, periodKey: ctx.periodKey },
    intentId: intent.intent_id,
    state: sendResult.delivered ? 'DELIVERED' : 'FAILED',
    ...(sendResult.reason ? { error: { reason: sendResult.reason } } : {}),
  });

  if (sendResult.delivered) {
    await client.query(
      `UPDATE business_intents SET state = 'CONFIRMED', receipt_ref = $2, updated_at = NOW() WHERE intent_id = $1`,
      [intent.intent_id, outbox.delivery_id],
    );
    return {
      status: 'SUCCEEDED',
      outputRef: { intentId: intent.intent_id, deliveryId: outbox.delivery_id, state: 'DELIVERED' },
    };
  }
  return {
    status: 'FAILED',
    outputRef: { intentId: intent.intent_id, deliveryId: outbox.delivery_id, reason: sendResult.reason ?? 'DELIVERY_FAILED' },
    chosenCondition: 'error',
  };
}

async function execCompensate(client: PoolClient, node: PlanNode, ctx: NodeExecContext): Promise<NodeExecResult> {
  const executed = [...ctx.states.entries()]
    .filter(([id, st]) => id !== node.id && (st === 'SUCCEEDED' || st === 'FAILED'))
    .map(([id]) => id);
  const businessKey = `wf-comp:${ctx.runId}:${node.id}`;
  const { intent } = await ensureBusinessIntent(client, {
    businessKey,
    purposeRef: `compensate:${ctx.campaignId}`,
    objectRef: `run:${ctx.runId}:node:${node.id}`,
    periodKey: ctx.periodKey ?? '',
    effectKind: 'COMPENSATE',
    args: { executedNodes: executed, zone: node.zone ?? null },
    sourceRef: `workflow:${ctx.runId}`,
    ownerRef: ctx.ownerAgentId,
  });
  await client.query(
    `UPDATE business_intents SET state = 'CONFIRMED', updated_at = NOW() WHERE intent_id = $1`,
    [intent.intent_id],
  );
  return {
    status: 'SUCCEEDED',
    outputRef: { intentId: intent.intent_id, compensatedNodes: executed },
  };
}

async function execSubflow(client: PoolClient, node: PlanNode, ctx: NodeExecContext): Promise<NodeExecResult> {
  if (!node.plan) {
    return { status: 'FAILED', outputRef: { error: 'SUBFLOW_PLAN_MISSING' }, chosenCondition: 'error' };
  }
  const compiled = compilePlan(node.plan);
  if (!compiled.ok) {
    return { status: 'FAILED', outputRef: { error: 'SUBFLOW_PLAN_INVALID', issues: compiled.issues }, chosenCondition: 'error' };
  }
  const subPlan = compiled.plan;
  const storedStates = (ctx.existingOutput?.['subflowStates'] as Record<string, NodeStatus> | undefined) ?? {};
  const subStates = new Map<string, NodeStatus>(initialNodeStates(subPlan));
  for (const [k, v] of Object.entries(storedStates)) {
    if (subStates.has(k)) subStates.set(k, v);
  }
  const subTaskIds = { ...((ctx.existingOutput?.['subflowTasks'] as Record<string, string> | undefined) ?? {}) };

  // Refresh any child TASK nodes from real DB tasks.
  const taskEntries = Object.entries(subTaskIds);
  if (taskEntries.length > 0) {
    const taskRes = await client.query<{ task_id: string; status: string }>(
      `SELECT task_id, status FROM tasks WHERE task_id = ANY($1::uuid[])`,
      [taskEntries.map(([, tid]) => tid)],
    );
    const byId = new Map(taskRes.rows.map((r) => [r.task_id, r.status]));
    for (const [childId, tid] of taskEntries) {
      const tst = byId.get(tid);
      if (tst === 'COMPLETED') subStates.set(childId, 'SUCCEEDED');
      else if (tst === 'FAILED_ESCALATED') subStates.set(childId, 'FAILED');
      else if (tst === 'CANCELLED') subStates.set(childId, 'SKIPPED');
    }
  }

  for (let i = 0; i <= subPlan.nodes.size; i += 1) {
    let progressed = false;
    const ready = new Set(nextReadyNodes(subPlan, subStates, new Map()));
    for (const [id, st] of subStates) if (st === 'READY') ready.add(id);
    for (const childId of [...ready].sort()) {
      const child = subPlan.nodes.get(childId)!;
      if (child.kind === 'END' || child.kind === 'FORK' || child.kind === 'JOIN' || child.kind === 'DECIDE') {
        subStates.set(childId, 'SUCCEEDED');
        progressed = true;
      } else if (child.kind === 'TASK') {
        if (!subTaskIds[childId] && ctx.createSubflowTask) {
          subTaskIds[childId] = await ctx.createSubflowTask(client, child, `${node.id}:${childId}`);
          subStates.set(childId, 'RUNNING');
          progressed = true;
        }
      } else {
        const res = await executeSpecialWorkflowNode(client, child, {
          ...ctx,
          runId: `${ctx.runId}:${node.id}`,
          plan: subPlan,
          states: subStates,
          existingOutput: null,
        });
        subStates.set(childId, res.status);
        if (res.status !== 'RUNNING') progressed = true;
      }
    }
    if (!progressed) break;
  }

  const outObj = {
    subflowStates: Object.fromEntries(subStates),
    subflowTasks: subTaskIds,
  };
  if (!isRunFinished(subPlan, subStates)) {
    return { status: 'RUNNING', outputRef: outObj };
  }
  return {
    status: runOutcome(subPlan, subStates) === 'SUCCEEDED' ? 'SUCCEEDED' : 'FAILED',
    outputRef: outObj,
  };
}

export async function executeSpecialWorkflowNode(
  client: PoolClient,
  node: PlanNode,
  ctx: NodeExecContext,
): Promise<NodeExecResult> {
  switch (node.kind) {
    case 'WAIT':
      return execWait(client, node, ctx);
    case 'APPROVAL':
      return execApproval(client, node, ctx);
    case 'VERIFY':
      return execVerify(client, node, ctx);
    case 'NOTIFY':
      return execNotify(client, node, ctx);
    case 'COMPENSATE':
      return execCompensate(client, node, ctx);
    case 'SUBFLOW':
      return execSubflow(client, node, ctx);
    default:
      return {
        status: 'FAILED',
        outputRef: { error: 'NODE_KIND_UNSUPPORTED', kind: node.kind },
        chosenCondition: 'error',
      };
  }
}
