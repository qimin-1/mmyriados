/**
 * Run engine (V7.2 §04.3, D43/D44): turns a published plan into real tasks, and
 * derives every node status from the work that actually happened.
 *
 * Two rules shape this module:
 *   * a node never reports progress it did not observe — TASK nodes read the task's
 *     real status, and the run's outcome is derived from which END node was reached;
 *   * a call repeated with the same trigger key returns the first run instead of
 *     creating a second one, so a schedule tick or a recovery retry is idempotent.
 *
 * Node kinds this build can execute: TASK, DECIDE, FORK, JOIN, END. WAIT, APPROVAL,
 * VERIFY, NOTIFY, COMPENSATE and SUBFLOW are accepted by the compiler but stop at
 * READY with an explicit reason; pretending they succeeded would be the exact
 * "unknown treated as success" failure the spec forbids.
 */
import { withTransaction } from '@ai-town/kernel-core';
import {
  compilePlan,
  conditionSatisfied,
  initialNodeStates,
  isRunFinished,
  nextReadyNodes,
  runOutcome,
  type CompiledPlan,
  type NodeStatus,
  type PlanGraph,
  type PlanNode,
} from '@ai-town/workflow';
import type { Pool, PoolClient } from 'pg';
import { CampaignError } from './campaign-service.js';
import { evaluateDecision } from './workflow-decision-eval.js';
import { executeSpecialWorkflowNode } from './workflow-node-executors.js';

/** The one thing the runner needs from the event queue. */
export interface DispatchPort {
  enqueueTaskDispatch(
    client: PoolClient,
    input: { taskId: string; agentId: string | null },
  ): Promise<void>;
}

/**
 * Adapts the kernel event queue to `DispatchPort`.
 *
 * Shared by the routes and the maintenance ticker so a task created by a run is
 * dispatched through exactly the same event shape as a task created by hand.
 */
export function eventQueueDispatch(queue: {
  enqueueEvent(client: never, input: never): Promise<unknown>;
}): DispatchPort {
  return {
    async enqueueTaskDispatch(client, { taskId, agentId }) {
      if (!agentId) return;
      await queue.enqueueEvent(client as never, {
        eventType: 'TASK_DISPATCH',
        targetAgentId: agentId,
        priority: 100,
        urgent: true,
        payload: { taskId },
      } as never);
    },
  };
}

export interface StartRunInput {
  readonly campaignId: string;
  readonly triggerSource: 'MANUAL' | 'SCHEDULE' | 'RECOVERY' | 'REPEAT';
  readonly triggerKey?: string;
  readonly periodKey?: string | null;
  readonly now?: Date;
}

export interface StartedRun {
  readonly created: boolean;
  readonly runId: string;
  readonly status: string;
  readonly createdTasks: number;
  readonly queued?: boolean;
  readonly nodeCount: number;
}

/** Node kinds this engine can move forward; everything else stops at READY. */
export const EXECUTABLE_KINDS: ReadonlySet<string> = new Set([
  'TASK',
  'DECIDE',
  'FORK',
  'JOIN',
  'END',
  'WAIT',
  'APPROVAL',
  'VERIFY',
  'NOTIFY',
  'COMPENSATE',
  'SUBFLOW',
]);

const CONTINUABLE_SPECIAL_KINDS: ReadonlySet<string> = new Set(['WAIT', 'APPROVAL', 'SUBFLOW']);

export async function startRun(
  deps: { pool: Pool; dispatch: DispatchPort; publishVisual?: (type: string, payload: Record<string, unknown>) => void },
  input: StartRunInput,
): Promise<StartedRun> {
  const now = input.now ?? new Date();
  const result = await withTransaction(deps.pool, async (client) => {
    const locked = await client.query<{
      campaign_id: string;
      title: string;
      status: string;
      owner_agent_id: string | null;
      overlap_policy: string;
      daily_token_budget: string;
    }>(
      `SELECT campaign_id, title, status, owner_agent_id, overlap_policy, daily_token_budget
         FROM campaigns WHERE campaign_id = $1 FOR UPDATE`,
      [input.campaignId],
    );
    const campaign = locked.rows[0];
    if (!campaign) throw new CampaignError('CAMPAIGN_NOT_FOUND', 'campaign not found', 404);
    if (campaign.status !== 'ACTIVE') {
      throw new CampaignError(
        'CAMPAIGN_NOT_RUNNABLE',
        `a campaign in ${campaign.status} does not start new runs`,
        409,
        { status: campaign.status },
      );
    }

    const planRow = await client.query<{ plan_id: string; plan_version: number; graph: PlanGraph }>(
      `SELECT plan_id, plan_version, graph FROM workflow_versions
        WHERE campaign_id = $1 AND status = 'PUBLISHED'
        ORDER BY plan_version DESC LIMIT 1`,
      [input.campaignId],
    );
    const planVersionRow = planRow.rows[0];
    if (!planVersionRow) {
      throw new CampaignError('CAMPAIGN_NO_PLAN', 'publish a plan before running this goal', 409);
    }
    const compiled = compilePlan(planVersionRow.graph);
    if (!compiled.ok) {
      throw new CampaignError('CAMPAIGN_PLAN_INVALID', 'the stored plan no longer compiles', 409, compiled.issues);
    }
    const plan = compiled.plan;

    /*
     * Overlap policy, the one part that is decided before any row exists.
     *
     * QUEUE means the previous run of this goal is still open: the honest answer is
     * "queued behind it", not a second concurrent run. LATEST/MERGE/PARALLEL are
     * explicit opt-ins and are left to the caller's own batch semantics.
     */
    if (campaign.overlap_policy === 'QUEUE') {
      const open = await client.query<{ run_id: string }>(
        `SELECT run_id FROM workflow_runs
          WHERE campaign_id = $1 AND status = 'RUNNING'
          ORDER BY started_at ASC LIMIT 1`,
        [input.campaignId],
      );
      const openRun = open.rows[0];
      if (openRun) {
        return {
          started: {
            created: false,
            queued: true,
            runId: openRun.run_id,
            status: 'RUNNING',
            createdTasks: 0,
            nodeCount: 0,
          } satisfies StartedRun,
          plan,
          triggerKey: '',
        };
      }
    }

    const triggerKey =
      input.triggerKey ??
      `campaign:${input.campaignId}:${input.triggerSource.toLowerCase()}:${
        input.periodKey ?? now.toISOString()
      }`;
    const inserted = await client.query<{ run_id: string }>(
      `INSERT INTO workflow_runs
         (campaign_id, plan_id, plan_version, trigger_key, trigger_source, period_key)
       VALUES ($1, $2, $3, $4, $5, $6)
       ON CONFLICT (trigger_key) DO NOTHING
       RETURNING run_id`,
      [
        input.campaignId,
        planVersionRow.plan_id,
        planVersionRow.plan_version,
        triggerKey,
        input.triggerSource,
        input.periodKey ?? null,
      ],
    );
    const freshRun = inserted.rows[0];
    if (!freshRun) {
      const existing = await client.query<{ run_id: string; status: string }>(
        `SELECT run_id, status FROM workflow_runs WHERE trigger_key = $1`,
        [triggerKey],
      );
      const row = existing.rows[0]!;
      return {
        started: {
          created: false,
          runId: row.run_id,
          status: row.status,
          createdTasks: 0,
          nodeCount: 0,
        } satisfies StartedRun,
        plan,
        triggerKey,
      };
    }
    const runId = freshRun.run_id;

    // Instantiate every node up front so "what is still pending" is a query, not a guess.
    const states = initialNodeStates(plan);
    for (const [nodeId, node] of plan.nodes) {
      await client.query(
        `INSERT INTO workflow_nodes (run_id, node_id, kind, status)
         VALUES ($1, $2, $3, $4)`,
        [runId, nodeId, node.kind, states.get(nodeId) ?? 'PENDING'],
      );
    }

    let createdTasks = 0;
    const advanced = await advanceRun(client, deps, {
      runId,
      campaignId: input.campaignId,
      campaignTitle: campaign.title,
      ownerAgentId: campaign.owner_agent_id,
      plan,
      periodKey: input.periodKey ?? null,
      now,
    });
    createdTasks += advanced.createdTasks;

    const finished = updatedRunStatus(plan, advanced.states);
    await client.query(
      `UPDATE workflow_runs
          SET status = $2::varchar,
              ended_at = CASE WHEN $2::text = 'RUNNING' THEN NULL ELSE NOW() END,
              summary = $3::jsonb
        WHERE run_id = $1`,
      [
        runId,
        finished,
        JSON.stringify({
          planVersion: planVersionRow.plan_version,
          nodes: plan.nodes.size,
          tasksCreated: createdTasks,
          stalled: advanced.stalled,
        }),
      ],
    );

    return {
      started: {
        created: true,
        runId,
        status: finished,
        createdTasks,
        nodeCount: plan.nodes.size,
      } satisfies StartedRun,
      plan,
      triggerKey,
    };
  });

  if (result.started.created) {
    deps.publishVisual?.('CAMPAIGN_RUN_STARTED', {
      campaignId: input.campaignId,
      runId: result.started.runId,
      tasks: result.started.createdTasks,
      source: input.triggerSource,
    });
  }
  return result.started;
}

function updatedRunStatus(plan: CompiledPlan, states: ReadonlyMap<string, NodeStatus>): string {
  if (!isRunFinished(plan, states)) return 'RUNNING';
  return runOutcome(plan, states);
}

interface AdvanceInput {
  readonly runId: string;
  readonly campaignId: string;
  readonly campaignTitle: string;
  readonly ownerAgentId: string | null;
  readonly plan: CompiledPlan;
  readonly periodKey: string | null;
  readonly now: Date;
}

interface AdvanceOutcome {
  readonly createdTasks: number;
  readonly states: Map<string, NodeStatus>;
  /** Nodes that are READY but whose kind has no executor in this build. */
  readonly stalled: readonly string[];
}

/**
 * Walks the plan from its current state as far as real facts allow.
 *
 * The loop is bounded by the node count: every iteration must terminalize at least one
 * node, so a malformed graph cannot spin here.
 */
async function advanceRun(
  client: PoolClient,
  deps: { dispatch: DispatchPort },
  input: AdvanceInput,
): Promise<AdvanceOutcome> {
  const nodes = await loadNodeRows(client, input.runId);
  const states = new Map<string, NodeStatus>();
  for (const [nodeId, row] of nodes) {
    const derived = (
      row.taskStatus ? mapTaskStatus(row.taskStatus) : (row.status as NodeStatus)
    ) as NodeStatus;
    states.set(nodeId, derived);
    /*
     * A TASK node's real status lives on its task row. When the task finished, the
     * node row must say so too — deriving the state in memory only made the run report
     * SUCCEEDED while the node detail still read RUNNING.
     *
     * The task's checkpoint summary is its deliverable; without copying it onto the
     * node, a run's outcomes list was just statuses and the owner had to dig through
     * activation logs to find what the work actually produced.
     */
    if (row.taskStatus) {
      const terminal = derived === 'SUCCEEDED' || derived === 'FAILED' || derived === 'SKIPPED';
      const summary = (row.taskSummary ?? '').trim();
      const hasResult = typeof row.outputRef?.['summary'] === 'string';
      const artifacts = Array.isArray(row.taskArtifacts) ? row.taskArtifacts : [];
      const evidence = Array.isArray(row.taskEvidence) ? row.taskEvidence : [];
      if (
        derived !== row.status ||
        (terminal && !hasResult && (summary.length > 0 || artifacts.length > 0 || evidence.length > 0))
      ) {
        const resultRef = terminal
          ? {
              ...(row.outputRef ?? {}),
              ...(summary.length > 0 ? { summary: summary.slice(0, 2000) } : {}),
              ...(artifacts.length > 0 ? { artifacts } : {}),
              ...(evidence.length > 0 ? { evidence } : {}),
            }
          : null;
        await setNodeState(client, input.runId, nodeId, derived, {
          ...(resultRef ? { outputRef: resultRef } : {}),
          endedAt: input.now,
        });
      }
    }
  }
  let createdTasks = 0;
  const stalled: string[] = [];
  const chosenByNode = new Map<string, string[]>();
  for (const [nid, row] of nodes) {
    const ch = row.outputRef?.['chosen'];
    if (typeof ch === 'string' && ch.length > 0) chosenByNode.set(nid, [ch]);
  }

  for (let guard = 0; guard <= input.plan.nodes.size + 1; guard += 1) {
    let changed = false;
    const candidates = new Set<string>(nextReadyNodes(input.plan, states, chosenByNode));
    for (const [id, status] of states) {
      if (status === 'READY') candidates.add(id);
      const kind = input.plan.nodes.get(id)?.kind ?? '';
      if (status === 'RUNNING' && CONTINUABLE_SPECIAL_KINDS.has(kind)) candidates.add(id);
    }
    const ready = [...candidates].sort((a, b) => a.localeCompare(b));
    for (const nodeId of ready) {
      const node = input.plan.nodes.get(nodeId)!;
      if (node.kind === 'TASK') {
        const taskId = await createNodeTask(client, deps, input, node, nodes.get(nodeId)?.taskId ?? null);
        if (taskId !== null) {
          createdTasks += 1;
          states.set(nodeId, 'RUNNING');
          await setNodeState(client, input.runId, nodeId, 'RUNNING', {
            taskId,
            startedAt: input.now,
          });
          changed = true;
        }
        continue;
      }
      if (node.kind === 'DECIDE') {
        const decision = evaluateDecision(node, {
          nodes: states,
          campaign: { dailyTokenBudget: null },
          run: { periodKey: input.periodKey },
        }, input.plan);
        states.set(nodeId, 'SUCCEEDED');
        chosenByNode.set(nodeId, [decision.condition]);
        await setNodeState(client, input.runId, nodeId, 'SUCCEEDED', {
          outputRef: {
            value: decision.value ?? null,
            chosen: decision.condition,
            ...(decision.reason ? { reason: decision.reason } : {}),
          },
          endedAt: input.now,
        });
        changed = true;
        continue;
      }
      if (node.kind === 'FORK' || node.kind === 'JOIN') {
        if (node.kind === 'JOIN' && !joinReady(node, input.plan, states)) continue;
        const outcome = node.kind === 'FORK' ? 'SUCCEEDED' : joinOutcome(node, input.plan, states);
        states.set(nodeId, outcome);
        await setNodeState(client, input.runId, nodeId, outcome, { endedAt: input.now });
        changed = true;
        continue;
      }
      if (node.kind === 'END') {
        states.set(nodeId, 'SUCCEEDED');
        await setNodeState(client, input.runId, nodeId, 'SUCCEEDED', { endedAt: input.now });
        changed = true;
        continue;
      }
      if (EXECUTABLE_KINDS.has(node.kind)) {
        const res = await executeSpecialWorkflowNode(client, node, {
          runId: input.runId,
          campaignId: input.campaignId,
          campaignTitle: input.campaignTitle,
          ownerAgentId: input.ownerAgentId,
          periodKey: input.periodKey,
          plan: input.plan,
          states,
          now: input.now,
          existingOutput: nodes.get(nodeId)?.outputRef ?? null,
          createSubflowTask: async (c, childNode, scopedId) => {
            const tid = await createNodeTask(c, deps, input, childNode, null);
            return tid ?? scopedId;
          },
        });
        const prevStatus = states.get(nodeId);
        states.set(nodeId, res.status);
        const outPayload = res.chosenCondition
          ? { ...res.outputRef, chosen: res.chosenCondition }
          : res.outputRef;
        if (res.chosenCondition) chosenByNode.set(nodeId, [res.chosenCondition]);
        await setNodeState(client, input.runId, nodeId, res.status, {
          outputRef: outPayload,
          ...(prevStatus !== 'RUNNING' && res.status === 'RUNNING' ? { startedAt: input.now } : {}),
          ...(res.status !== 'RUNNING' ? { endedAt: input.now } : {}),
        });
        if (res.status !== 'RUNNING') changed = true;
        continue;
      }
      if (!stalled.includes(nodeId)) stalled.push(nodeId);
    }
    if (!changed) {
      /*
       * A branch that can never be taken must not hold the run open forever.
       *
       * Once every predecessor of a PENDING node is terminal and no edge into it is
       * satisfied, the node is unreachable for this run. It is marked SKIPPED (with a
       * reason) rather than left PENDING — otherwise a run that took the success
       * branch would never report finished because the failure branch still "waits".
       */
      let froze = false;
      for (const [nodeId, status] of states) {
        if (status !== 'PENDING') continue;
        const incoming = input.plan.incoming.get(nodeId) ?? [];
        if (incoming.length === 0) continue;
        const sourcesTerminal = incoming.every((edge) => {
          const sourceStatus = states.get(edge.from) ?? 'PENDING';
          return sourceStatus === 'SUCCEEDED' || sourceStatus === 'FAILED' || sourceStatus === 'SKIPPED';
        });
        const anySatisfied = incoming.some((edge) =>
          conditionSatisfied(edge.condition, states.get(edge.from) ?? 'PENDING', chosenByNode.get(edge.from)),
        );
        if (sourcesTerminal && !anySatisfied) {
          states.set(nodeId, 'SKIPPED');
          await setNodeState(client, input.runId, nodeId, 'SKIPPED', { endedAt: input.now });
          froze = true;
        }
      }
      if (!froze) break;
    }
  }

  return { createdTasks, states, stalled };
}

async function loadNodeRows(
  client: PoolClient,
  runId: string,
): Promise<
  Map<
    string,
    {
      status: string;
      taskId: string | null;
      taskStatus: string | null;
      outputRef: Record<string, unknown> | null;
      taskSummary: string | null;
      taskArtifacts: unknown[] | null;
      taskEvidence: unknown[] | null;
    }
  >
> {
  const res = await client.query<{
    node_id: string;
    status: string;
    task_id: string | null;
    task_status: string | null;
    output_ref: Record<string, unknown> | null;
    task_summary: string | null;
    task_artifacts: unknown[] | null;
    task_evidence: unknown[] | null;
  }>(
    `SELECT n.node_id, n.status, n.task_id, t.status AS task_status, n.output_ref,
            cp.compacted_summary AS task_summary, t.output_artifacts AS task_artifacts,
            t.inspection_evidence AS task_evidence
       FROM workflow_nodes n
       LEFT JOIN tasks t ON t.task_id = n.task_id
       LEFT JOIN task_checkpoints cp ON cp.task_id = n.task_id
      WHERE n.run_id = $1`,
    [runId],
  );
  const map = new Map<
    string,
    {
      status: string;
      taskId: string | null;
      taskStatus: string | null;
      outputRef: Record<string, unknown> | null;
      taskSummary: string | null;
      taskArtifacts: unknown[] | null;
      taskEvidence: unknown[] | null;
    }
  >();
  for (const row of res.rows) {
    map.set(row.node_id, {
      status: row.status,
      taskId: row.task_id,
      taskStatus: row.task_status,
      outputRef: row.output_ref,
      taskSummary: row.task_summary,
      taskArtifacts: row.task_artifacts,
      taskEvidence: row.task_evidence,
    });
  }
  return map;
}

function mapTaskStatus(status: string): NodeStatus {
  switch (status) {
    case 'COMPLETED':
      return 'SUCCEEDED';
    case 'FAILED_ESCALATED':
      return 'FAILED';
    case 'CANCELLED':
      return 'SKIPPED';
    case 'RUNNING':
    case 'WAITING_ASYNC':
    case 'SUSPENDED_QUOTA':
    case 'SUSPENDED_APPROVAL':
    case 'SUSPENDED_HUMAN_ASSIST':
    case 'VERIFY_PENDING':
    case 'REJECTED_REWORK':
    case 'RECONCILING':
    case 'CANCEL_REQUESTED':
      return 'RUNNING';
    default:
      return 'RUNNING';
  }
}

async function createNodeTask(
  client: PoolClient,
  deps: { dispatch: DispatchPort },
  input: AdvanceInput,
  node: PlanNode,
  existingTaskId: string | null,
): Promise<string | null> {
  if (existingTaskId) return null; // one task per node instance: retries belong to the task
  const title = `${input.campaignTitle} · ${node.id}`.slice(0, 256);
  const budget = typeof node.budget === 'number' && node.budget > 0 ? Math.trunc(node.budget) : 150_000;
  const dueAt = node.timeout ? new Date(input.now.getTime() + parseDurationMs(node.timeout)) : null;
  const created = await client.query<{ task_id: string }>(
    `INSERT INTO tasks
       (campaign_id, run_id, node_id, title, target_zone_id, assigned_agent_id,
        status, priority, objective_spec, virtual_token_limit, due_at)
     VALUES ($1, $2, $3, $4, $5, $6, 'QUEUED', 60, $7::jsonb, $8, $9)
     RETURNING task_id`,
    [
      input.campaignId,
      input.runId,
      node.id,
      title,
      node.zone,
      input.ownerAgentId,
      JSON.stringify({
        campaignId: input.campaignId,
        runId: input.runId,
        nodeId: node.id,
        accept: node.accept ?? null,
        capability: node.capability ?? null,
        output: node.output ?? null,
        periodKey: input.periodKey,
      }),
      budget,
      dueAt,
    ],
  );
  const taskId = created.rows[0]!.task_id;
  await deps.dispatch.enqueueTaskDispatch(client, {
    taskId,
    agentId: input.ownerAgentId,
  });
  return taskId;
}

async function setNodeState(
  client: PoolClient,
  runId: string,
  nodeId: string,
  status: NodeStatus,
  extra: { taskId?: string; outputRef?: Record<string, unknown>; endedAt?: Date; startedAt?: Date } = {},
): Promise<void> {
  await client.query(
    `UPDATE workflow_nodes
        SET status = $3::varchar,
            task_id = COALESCE($4::uuid, task_id),
            output_ref = COALESCE($5::jsonb, output_ref),
            started_at = COALESCE($6::timestamptz, started_at),
            ended_at = COALESCE($7::timestamptz, ended_at),
            attempts = CASE WHEN $3::text = 'RUNNING' THEN attempts + 1 ELSE attempts END
      WHERE run_id = $1 AND node_id = $2`,
    [
      runId,
      nodeId,
      status,
      extra.taskId ?? null,
      extra.outputRef ? JSON.stringify(extra.outputRef) : null,
      extra.startedAt ?? null,
      extra.endedAt ?? null,
    ],
  );
}

export { evaluateDecision } from './workflow-decision-eval.js';

function joinReady(node: PlanNode, plan: CompiledPlan, states: ReadonlyMap<string, NodeStatus>): boolean {
  const incoming = plan.incoming.get(node.id) ?? [];
  return incoming.every((edge) => {
    const status = states.get(edge.from) ?? 'PENDING';
    return status === 'SUCCEEDED' || status === 'FAILED' || status === 'SKIPPED';
  });
}

function joinOutcome(
  node: PlanNode,
  plan: CompiledPlan,
  states: ReadonlyMap<string, NodeStatus>,
): NodeStatus {
  const incoming = plan.incoming.get(node.id) ?? [];
  const satisfied = incoming.filter((edge) => conditionSatisfied(edge.condition, states.get(edge.from) ?? 'PENDING'));
  switch (node.mode) {
    case 'ANY':
      return satisfied.length > 0 ? 'SUCCEEDED' : 'FAILED';
    case 'QUORUM':
      return satisfied.length >= (node.quorum ?? 1) ? 'SUCCEEDED' : 'FAILED';
    case 'ALL':
    default:
      return satisfied.length === incoming.length ? 'SUCCEEDED' : 'FAILED';
  }
}

export function parseDurationMs(value: string): number {
  const match = /^PT(\d+(?:\.\d+)?)([SMH])$/.exec(value);
  if (!match) return 0;
  const amount = Number(match[1]);
  const unit = match[2];
  const factor = unit === 'S' ? 1_000 : unit === 'M' ? 60_000 : 3_600_000;
  return Math.round(amount * factor);
}

/**
 * Re-derives node and run status from task facts. Safe to call at any time.
 *
 * Called by GET /api/runs/:id (the console opening a run) and by the maintenance
 * ticker (nobody opening it), so a finished task closes its node even when the page
 * is shut.
 */
export async function syncRun(
  deps: { pool: Pool; dispatch: DispatchPort },
  runId: string,
): Promise<{ run: Record<string, unknown>; nodes: Array<Record<string, unknown>> } | null> {
  return withTransaction(deps.pool, async (client) => {
    const runRes = await client.query<{
      run_id: string;
      campaign_id: string;
      plan_id: string;
      status: string;
      period_key: string | null;
    }>(
      `SELECT run_id, campaign_id, plan_id, status, period_key
         FROM workflow_runs WHERE run_id = $1 FOR UPDATE`,
      [runId],
    );
    const run = runRes.rows[0];
    if (!run) return null;
    if (run.status !== 'RUNNING') {
      const nodes = await client.query(
        `SELECT node_id, kind, status, task_id, attempts, output_ref, error, started_at, ended_at
           FROM workflow_nodes WHERE run_id = $1 ORDER BY node_id`,
        [runId],
      );
      return { run: run as unknown as Record<string, unknown>, nodes: nodes.rows };
    }

    const planRow = await client.query<{ graph: PlanGraph }>(
      `SELECT graph FROM workflow_versions WHERE plan_id = $1`,
      [run.plan_id],
    );
    const compiled = compilePlan(planRow.rows[0]?.graph);
    if (!compiled.ok) {
      await client.query(
        `UPDATE workflow_runs SET status = 'FAILED', ended_at = NOW(), summary = summary || $2::jsonb
          WHERE run_id = $1`,
        [runId, JSON.stringify({ error: 'stored plan no longer compiles' })],
      );
      return {
        run: { ...run, status: 'FAILED' } as Record<string, unknown>,
        nodes: [],
      };
    }
    const plan = compiled.plan;
    const campaign = await client.query<{ title: string; owner_agent_id: string | null }>(
      `SELECT title, owner_agent_id FROM campaigns WHERE campaign_id = $1`,
      [run.campaign_id],
    );
    const campaignRow = campaign.rows[0];

    const advanced = await advanceRun(client, deps, {
      runId,
      campaignId: run.campaign_id,
      campaignTitle: campaignRow?.title ?? 'campaign',
      ownerAgentId: campaignRow?.owner_agent_id ?? null,
      plan,
      periodKey: run.period_key,
      now: new Date(),
    });

    const status = updatedRunStatus(plan, advanced.states);
    await client.query(
      `UPDATE workflow_runs
          SET status = $2::varchar,
              ended_at = CASE WHEN $2::text = 'RUNNING' THEN NULL ELSE NOW() END,
              summary = summary || $3::jsonb
        WHERE run_id = $1`,
      [
        runId,
        status,
        JSON.stringify({
          tasksCreated: advanced.createdTasks,
          stalled: advanced.stalled,
          syncedAt: new Date().toISOString(),
        }),
      ],
    );

    const nodes = await client.query(
      `SELECT node_id, kind, status, task_id, attempts, output_ref, error, started_at, ended_at
         FROM workflow_nodes WHERE run_id = $1 ORDER BY node_id`,
      [runId],
    );
    return {
      run: { ...run, status } as Record<string, unknown>,
      nodes: nodes.rows,
    };
  });
}

/** Bounded sweep for the maintenance ticker: nobody has to open a page for runs to close. */
export async function syncOpenRuns(
  deps: { pool: Pool; dispatch: DispatchPort },
  limit = 20,
): Promise<number> {
  const open = await deps.pool.query<{ run_id: string }>(
    `SELECT run_id FROM workflow_runs WHERE status = 'RUNNING' ORDER BY started_at ASC LIMIT $1`,
    [limit],
  );
  let synced = 0;
  for (const row of open.rows) {
    try {
      await syncRun(deps, row.run_id);
      synced += 1;
    } catch {
      // One broken run must not stop the sweep; it will be retried next tick.
    }
  }
  return synced;
}
