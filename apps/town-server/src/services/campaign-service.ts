/**
 * Campaign lifecycle (V7.2 §04.1) — the half the console could not reach.
 *
 * Before this module a campaign was a row written by a war-room verdict: no owner,
 * no plan, no state machine, and no route that could read or change it. Here the
 * goal gets what §04.1 requires: an owner and deputy, a scope, a review date, an
 * overlap policy, a version that advances on every change, and one guarded
 * transition table.
 *
 * Nothing here starts work. `publishPlan` makes a goal runnable and `workflow-runner`
 * executes it; keeping the two apart is what lets the console show a DRAFT goal with
 * a plan that has never run.
 */
import { compilePlan, type PlanGraph } from '@ai-town/workflow';
import type { Pool, PoolClient } from 'pg';
import { withTransaction } from '@ai-town/kernel-core';
import { isEmergencyStopped } from './emergency-stop.js';

export type CampaignStatus =
  | 'DRAFT'
  | 'ACTIVE'
  | 'BLOCKED'
  | 'REVIEW'
  | 'PAUSED'
  | 'COMPLETED'
  | 'CANCELLED';

export type OverlapPolicy = 'QUEUE' | 'LATEST' | 'MERGE' | 'PARALLEL';

export interface CampaignRow {
  campaign_id: string;
  title: string;
  user_raw_goal: string;
  status: CampaignStatus;
  trigger_spec: Record<string, unknown>;
  workflow_dag_spec: Record<string, unknown>;
  outcome_metrics_json: Record<string, unknown>;
  daily_token_budget: string | number;
  owner_agent_id: string | null;
  deputy_id: string | null;
  scope: Record<string, unknown>;
  plan_version: number;
  review_at: Date | null;
  deadline: Date | null;
  stop_rule: Record<string, unknown>;
  notification: Record<string, unknown>;
  overlap_policy: OverlapPolicy;
  input_policy: Record<string, unknown>;
  delivery_policy: Record<string, unknown>;
  version: number;
  closed_reason: string | null;
  created_at: Date;
  updated_at: Date;
}

export interface CreateCampaignInput {
  readonly title: string;
  readonly userRawGoal: string;
  readonly ownerAgentId: string;
  readonly deputyId?: string | null;
  readonly scope?: Record<string, unknown>;
  readonly triggerSpec?: Record<string, unknown>;
  readonly outcomeMetrics?: Record<string, unknown>;
  readonly dailyTokenBudget?: number;
  readonly reviewAt?: Date | null;
  readonly deadline?: Date | null;
  readonly stopRule?: Record<string, unknown>;
  readonly notification?: Record<string, unknown>;
  readonly overlapPolicy?: OverlapPolicy;
  readonly inputPolicy?: Record<string, unknown>;
  readonly deliveryPolicy?: Record<string, unknown>;
}

export class CampaignError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly status = 409,
    readonly detail?: unknown,
  ) {
    super(message);
  }
}

/** Actions §04.1 allows, and the states each may start from. */
const TRANSITIONS: Record<string, { from: readonly CampaignStatus[]; to: CampaignStatus }> = {
  pause: { from: ['DRAFT', 'ACTIVE', 'BLOCKED', 'REVIEW'], to: 'PAUSED' },
  resume: { from: ['PAUSED'], to: 'ACTIVE' },
  review: { from: ['ACTIVE', 'BLOCKED'], to: 'REVIEW' },
  finish: { from: ['ACTIVE', 'REVIEW', 'BLOCKED', 'PAUSED'], to: 'COMPLETED' },
  cancel: { from: ['DRAFT', 'ACTIVE', 'BLOCKED', 'REVIEW', 'PAUSED'], to: 'CANCELLED' },
};

export const CAMPAIGN_ACTIONS = Object.keys(TRANSITIONS) as readonly string[];

export async function createCampaign(pool: Pool, input: CreateCampaignInput): Promise<CampaignRow> {
  if (!input.title.trim()) {
    throw new CampaignError('CAMPAIGN_TITLE_MISSING', 'a campaign needs a title', 400);
  }
  if (!input.userRawGoal.trim()) {
    throw new CampaignError('CAMPAIGN_GOAL_MISSING', 'a campaign keeps the owner wording', 400);
  }
  const owner = await pool.query<{ agent_id: string }>(
    `SELECT agent_id FROM agents WHERE agent_id = $1 AND archived_at IS NULL`,
    [input.ownerAgentId],
  );
  if (owner.rowCount === 0) {
    throw new CampaignError('CAMPAIGN_OWNER_UNKNOWN', `unknown or archived owner ${input.ownerAgentId}`, 400);
  }
  if (input.deputyId) {
    const deputy = await pool.query<{ agent_id: string }>(
      `SELECT agent_id FROM agents WHERE agent_id = $1 AND archived_at IS NULL`,
      [input.deputyId],
    );
    if (deputy.rowCount === 0) {
      throw new CampaignError('CAMPAIGN_DEPUTY_UNKNOWN', `unknown or archived deputy ${input.deputyId}`, 400);
    }
    if (input.deputyId === input.ownerAgentId) {
      throw new CampaignError('CAMPAIGN_DEPUTY_SELF', 'the deputy must differ from the owner', 400);
    }
  }
  const budget = input.dailyTokenBudget ?? 2_000_000;
  if (!Number.isFinite(budget) || budget <= 0) {
    throw new CampaignError('CAMPAIGN_BUDGET_INVALID', 'the daily token budget must be positive', 400);
  }
  const created = await pool.query<CampaignRow>(
    `INSERT INTO campaigns (
       title, user_raw_goal, status, trigger_spec, outcome_metrics_json,
       daily_token_budget, owner_agent_id, deputy_id, scope, review_at, deadline,
       stop_rule, notification, overlap_policy, input_policy, delivery_policy
     ) VALUES ($1, $2, 'DRAFT', $3::jsonb, $4::jsonb, $5, $6, $7, $8::jsonb, $9, $10,
               $11::jsonb, $12::jsonb, $13, $14::jsonb, $15::jsonb)
     RETURNING *`,
    [
      input.title.trim().slice(0, 256),
      input.userRawGoal,
      JSON.stringify(input.triggerSpec ?? {}),
      JSON.stringify(input.outcomeMetrics ?? {}),
      budget,
      input.ownerAgentId,
      input.deputyId ?? null,
      JSON.stringify(input.scope ?? {}),
      input.reviewAt ?? null,
      input.deadline ?? null,
      JSON.stringify(input.stopRule ?? {}),
      JSON.stringify(input.notification ?? {}),
      input.overlapPolicy ?? 'QUEUE',
      JSON.stringify(input.inputPolicy ?? {}),
      JSON.stringify(input.deliveryPolicy ?? {}),
    ],
  );
  return created.rows[0]!;
}

export async function getCampaign(pool: Pool, campaignId: string): Promise<{
  campaign: CampaignRow;
  plan: { planId: string; planVersion: number; graph: PlanGraph; publishedAt: Date } | null;
  counts: { runs: number; openRuns: number; tasks: number };
} | null> {
  const found = await pool.query<CampaignRow>(`SELECT * FROM campaigns WHERE campaign_id = $1`, [
    campaignId,
  ]);
  const campaign = found.rows[0];
  if (!campaign) return null;
  const planRow = await pool.query<{
    plan_id: string;
    plan_version: number;
    graph: PlanGraph;
    published_at: Date;
  }>(
    `SELECT plan_id, plan_version, graph, published_at
       FROM workflow_versions WHERE campaign_id = $1 AND status = 'PUBLISHED'
      ORDER BY plan_version DESC LIMIT 1`,
    [campaignId],
  );
  const counts = await pool.query<{ runs: string; open_runs: string; tasks: string }>(
    `SELECT
       (SELECT count(*) FROM workflow_runs WHERE campaign_id = $1) AS runs,
       (SELECT count(*) FROM workflow_runs WHERE campaign_id = $1 AND status = 'RUNNING') AS open_runs,
       (SELECT count(*) FROM tasks WHERE campaign_id = $1) AS tasks`,
    [campaignId],
  );
  const row = counts.rows[0]!;
  const plan = planRow.rows[0];
  return {
    campaign,
    plan: plan
      ? { planId: plan.plan_id, planVersion: plan.plan_version, graph: plan.graph, publishedAt: plan.published_at }
      : null,
    counts: {
      runs: Number(row.runs),
      openRuns: Number(row.open_runs),
      tasks: Number(row.tasks),
    },
  };
}

export async function listCampaigns(
  pool: Pool,
  filter: { status?: string; limit?: number } = {},
): Promise<CampaignRow[]> {
  const limit = Math.max(1, Math.min(200, filter.limit ?? 100));
  if (filter.status) {
    const res = await pool.query<CampaignRow>(
      `SELECT * FROM campaigns WHERE status = $1 ORDER BY updated_at DESC LIMIT $2`,
      [filter.status, limit],
    );
    return res.rows;
  }
  const res = await pool.query<CampaignRow>(
    `SELECT * FROM campaigns ORDER BY updated_at DESC LIMIT $1`,
    [limit],
  );
  return res.rows;
}

/**
 * Publishes an immutable plan version and, when the goal has an owner, makes it ACTIVE.
 *
 * A goal without an owner stays DRAFT: §04.1 says ACTIVE requires a responsible person,
 * so turning it ACTIVE here would be a promise the town cannot keep.
 */
export async function publishPlan(
  pool: Pool,
  campaignId: string,
  graph: unknown,
  publishedBy: string,
): Promise<{ campaign: CampaignRow; planId: string; planVersion: number }> {
  const compiled = compilePlan(graph);
  if (!compiled.ok) {
    throw new CampaignError('CAMPAIGN_PLAN_INVALID', 'the plan does not compile', 400, compiled.issues);
  }
  return withTransaction(pool, async (client: PoolClient) => {
    const locked = await client.query<CampaignRow>(
      `SELECT * FROM campaigns WHERE campaign_id = $1 FOR UPDATE`,
      [campaignId],
    );
    const campaign = locked.rows[0];
    if (!campaign) throw new CampaignError('CAMPAIGN_NOT_FOUND', 'campaign not found', 404);
    if (campaign.status === 'COMPLETED' || campaign.status === 'CANCELLED') {
      throw new CampaignError(
        'CAMPAIGN_CLOSED',
        `a closed campaign takes no new plan (status ${campaign.status})`,
      );
    }
    const nextVersion = campaign.plan_version + 1;
    const inserted = await client.query<{ plan_id: string }>(
      `INSERT INTO workflow_versions (campaign_id, plan_version, graph, status, published_by)
       VALUES ($1, $2, $3::jsonb, 'PUBLISHED', $4) RETURNING plan_id`,
      [campaignId, nextVersion, JSON.stringify(graph), publishedBy],
    );
    // Retiring the previous revision would break a run that is still executing it:
    // §04.3 lets several batches run the version they started on.
    const nextStatus: CampaignStatus =
      campaign.status === 'DRAFT' && campaign.owner_agent_id ? 'ACTIVE' : campaign.status;
    const updated = await client.query<CampaignRow>(
      `UPDATE campaigns
          SET plan_version = $2, workflow_dag_spec = $3::jsonb, status = $4,
              version = version + 1, updated_at = NOW()
        WHERE campaign_id = $1
        RETURNING *`,
      [campaignId, nextVersion, JSON.stringify(graph), nextStatus],
    );
    return { campaign: updated.rows[0]!, planId: inserted.rows[0]!.plan_id, planVersion: nextVersion };
  });
}

/**
 * One guarded state change. The optimistic `expectedVersion` is optional: the console
 * sends it, and a stale screen gets a conflict instead of overwriting a newer state.
 */
export async function transitionCampaign(
  pool: Pool,
  campaignId: string,
  action: string,
  options: { reason?: string; expectedVersion?: number } = {},
): Promise<CampaignRow> {
  const rule = TRANSITIONS[action];
  if (!rule) {
    throw new CampaignError('CAMPAIGN_ACTION_UNKNOWN', `unknown action ${action}`, 400);
  }
  return withTransaction(pool, async (client: PoolClient) => {
    const locked = await client.query<CampaignRow>(
      `SELECT * FROM campaigns WHERE campaign_id = $1 FOR UPDATE`,
      [campaignId],
    );
    const campaign = locked.rows[0];
    if (!campaign) throw new CampaignError('CAMPAIGN_NOT_FOUND', 'campaign not found', 404);
    if (options.expectedVersion !== undefined && options.expectedVersion !== campaign.version) {
      throw new CampaignError(
        'CAMPAIGN_VERSION_CONFLICT',
        `the campaign moved to version ${campaign.version} since it was read`,
        409,
        { currentVersion: campaign.version },
      );
    }
    if (!rule.from.includes(campaign.status)) {
      throw new CampaignError(
        'CAMPAIGN_STATE_CONFLICT',
        `cannot ${action} a campaign in ${campaign.status}`,
        409,
        { status: campaign.status, allowedFrom: rule.from },
      );
    }
    if (action === 'resume' && campaign.plan_version === 0) {
      throw new CampaignError(
        'CAMPAIGN_NO_PLAN',
        'a campaign without a published plan cannot resume into work',
        409,
      );
    }
    const closed = rule.to === 'COMPLETED' || rule.to === 'CANCELLED';
    const updated = await client.query<CampaignRow>(
      `UPDATE campaigns
          SET status = $2,
              closed_reason = CASE WHEN $3::boolean THEN $4 ELSE closed_reason END,
              version = version + 1,
              updated_at = NOW()
        WHERE campaign_id = $1
        RETURNING *`,
      [campaignId, rule.to, closed, options.reason ?? null],
    );
    return updated.rows[0]!;
  });
}

export type CheckState = 'PASS' | 'LIMITED' | 'WAITING' | 'STOPPED' | 'UNKNOWN';

export interface ReadinessCheck {
  readonly key: string;
  readonly state: CheckState;
  readonly detail: string;
  /** What the owner (or console) can do about it. */
  readonly fix?: string;
}

export interface CampaignReadiness {
  readonly overall: 'READY' | 'LIMITED' | 'WAITING' | 'STOPPED';
  readonly campaignId: string;
  readonly checkedAt: string;
  readonly checks: readonly ReadinessCheck[];
}

/**
 * §00.6 preflight: the six questions a goal must answer before the owner closes the page.
 *
 * Read-only by contract — it counts rows and reads the emergency flag, reserves nothing
 * and calls no model. UNKNOWN never rounds up to PASS: a check that could not be
 * answered is reported as it is.
 */
export async function campaignReadiness(
  pool: Pool,
  campaignId: string,
): Promise<CampaignReadiness | null> {
  const found = await pool.query<CampaignRow>(`SELECT * FROM campaigns WHERE campaign_id = $1`, [
    campaignId,
  ]);
  const campaign = found.rows[0];
  if (!campaign) return null;
  const checks: ReadinessCheck[] = [];

  const stopped = await isEmergencyStopped(pool);
  checks.push({
    key: 'control',
    state: stopped ? 'STOPPED' : 'PASS',
    detail: stopped ? 'town emergency stop is engaged' : 'town control is free',
    ...(stopped ? { fix: 'resume the town from the console first' } : {}),
  });

  const planRow = await pool.query<{ plan_version: number; graph: PlanGraph }>(
    `SELECT plan_version, graph FROM workflow_versions
      WHERE campaign_id = $1 AND status = 'PUBLISHED'
      ORDER BY plan_version DESC LIMIT 1`,
    [campaignId],
  );
  const plan = planRow.rows[0];
  checks.push({
    key: 'plan',
    state: plan ? 'PASS' : 'WAITING',
    detail: plan ? `plan v${plan.plan_version} is published` : 'no published plan yet',
    ...(plan ? {} : { fix: 'publish a plan for this goal' }),
  });

  checks.push({
    key: 'owner',
    state: campaign.owner_agent_id ? 'PASS' : 'WAITING',
    detail: campaign.owner_agent_id
      ? `owner is ${campaign.owner_agent_id}`
      : 'no responsible agent is bound',
    ...(campaign.owner_agent_id ? {} : { fix: 'assign an owner' }),
  });

  checks.push({
    key: 'review',
    state: campaign.review_at ? 'PASS' : 'LIMITED',
    detail: campaign.review_at
      ? `next review ${campaign.review_at.toISOString()}`
      : 'no review date; a continuous goal still needs one',
    ...(campaign.review_at ? {} : { fix: 'set review_at' }),
  });

  const trigger = campaign.trigger_spec as { kind?: unknown; expr?: unknown; seconds?: unknown };
  const triggerOk =
    trigger.kind === 'MANUAL' ||
    (trigger.kind === 'CRON' && typeof trigger.expr === 'string' && trigger.expr.trim().split(/\s+/).length === 5) ||
    (trigger.kind === 'INTERVAL' && Number(trigger.seconds) >= 300);
  checks.push({
    key: 'trigger',
    state: triggerOk ? 'PASS' : 'LIMITED',
    detail: triggerOk
      ? `trigger is ${String(trigger.kind)}`
      : 'no usable trigger (MANUAL / CRON five fields / INTERVAL >= 300s)',
    ...(triggerOk ? {} : { fix: 'set trigger_spec' }),
  });

  if (plan) {
    const compiled = compilePlan(plan.graph);
    const zones = new Set<string>();
    if (compiled.ok) {
      for (const node of compiled.plan.nodes.values()) {
        if ((node.kind === 'TASK' || node.kind === 'COMPENSATE') && node.zone) zones.add(node.zone);
      }
    }
    const missing: string[] = [];
    if (zones.size > 0) {
      const existing = await pool.query<{ zone_id: string }>(
        `SELECT zone_id FROM zones WHERE zone_id = ANY($1::text[])`,
        [[...zones]],
      );
      const known = new Set(existing.rows.map((row) => row.zone_id));
      for (const zone of zones) if (!known.has(zone)) missing.push(zone);
    }
    checks.push({
      key: 'capability',
      state: compiled.ok && missing.length === 0 ? 'PASS' : 'WAITING',
      detail: compiled.ok
        ? missing.length === 0
          ? `all ${zones.size} target zone(s) are registered`
          : `missing zones: ${missing.join(', ')}`
        : 'the published plan no longer compiles',
      ...(compiled.ok && missing.length === 0 ? {} : { fix: 'register or install the missing zone' }),
    });
  } else {
    checks.push({
      key: 'capability',
      state: 'UNKNOWN',
      detail: 'no plan is published, so required zones cannot be listed',
    });
  }

  checks.push({
    key: 'budget',
    state: Number(campaign.daily_token_budget) > 0 ? 'PASS' : 'LIMITED',
    detail: `daily token budget ${String(campaign.daily_token_budget)}`,
    ...(Number(campaign.daily_token_budget) > 0 ? {} : { fix: 'raise the budget above zero' }),
  });

  const overall: CampaignReadiness['overall'] = stopped
    ? 'STOPPED'
    : checks.some((check) => check.state === 'WAITING' || check.state === 'STOPPED')
      ? 'WAITING'
      : checks.some((check) => check.state === 'LIMITED' || check.state === 'UNKNOWN')
        ? 'LIMITED'
        : 'READY';

  return {
    overall,
    campaignId,
    checkedAt: new Date().toISOString(),
    checks,
  };
}

export async function listCampaignRuns(
  pool: Pool,
  campaignId: string,
  limit = 50,
): Promise<Array<Record<string, unknown>>> {
  const res = await pool.query(
    `SELECT run_id, plan_version, trigger_source, trigger_key, period_key, status,
            started_at, ended_at, summary
       FROM workflow_runs WHERE campaign_id = $1
      ORDER BY started_at DESC LIMIT $2`,
    [campaignId, Math.max(1, Math.min(200, limit))],
  );
  return res.rows;
}

export async function listCampaignTasks(
  pool: Pool,
  campaignId: string,
  limit = 100,
): Promise<Array<Record<string, unknown>>> {
  const res = await pool.query(
    `SELECT task_id, run_id, node_id, title, status, target_zone_id,
            assigned_agent_id, reviewer_agent_id, created_at, completed_at
       FROM tasks WHERE campaign_id = $1
      ORDER BY created_at DESC LIMIT $2`,
    [campaignId, Math.max(1, Math.min(500, limit))],
  );
  return res.rows;
}
