/**
 * Run lifecycle controls & inspection queries (V7.2 §16.2 /runs).
 *
 * Kept separate from `workflow-runner.ts` to keep every file well below the
 * 800-line ceiling while giving `/api/runs` pause/resume/cancel/nodes/outcomes.
 */
import { withTransaction } from '@ai-town/kernel-core';
import type { Pool } from 'pg';
import { CampaignError } from './campaign-service.js';
import { syncRun, type DispatchPort } from './workflow-runner.js';

export interface RunSummaryRow {
  readonly run_id: string;
  readonly campaign_id: string;
  readonly plan_id: string;
  readonly plan_version: number;
  readonly trigger_key: string;
  readonly trigger_source: string;
  readonly period_key: string | null;
  readonly status: string;
  readonly started_at: Date;
  readonly ended_at: Date | null;
  readonly summary: Record<string, unknown>;
}

export async function listRuns(
  pool: Pool,
  filters: { campaignId?: string; status?: string; limit?: number } = {},
): Promise<RunSummaryRow[]> {
  const conds: string[] = [];
  const params: unknown[] = [];
  if (filters.campaignId) {
    params.push(filters.campaignId);
    conds.push(`campaign_id = $${params.length}`);
  }
  if (filters.status) {
    params.push(filters.status);
    conds.push(`status = $${params.length}`);
  }
  const limit = Math.min(100, Math.max(1, Number(filters.limit ?? 50)));
  params.push(limit);
  const where = conds.length > 0 ? `WHERE ${conds.join(' AND ')}` : '';
  const res = await pool.query<RunSummaryRow>(
    `SELECT run_id, campaign_id, plan_id, plan_version, trigger_key, trigger_source,
            period_key, status, started_at, ended_at, summary
       FROM workflow_runs ${where}
      ORDER BY started_at DESC
      LIMIT $${params.length}`,
    params,
  );
  return res.rows;
}

export async function pauseRun(pool: Pool, runId: string, reason = 'owner_paused'): Promise<RunSummaryRow> {
  return withTransaction(pool, async (client) => {
    const locked = await client.query<RunSummaryRow>(
      `SELECT * FROM workflow_runs WHERE run_id = $1 FOR UPDATE`,
      [runId],
    );
    const run = locked.rows[0];
    if (!run) throw new CampaignError('RUN_NOT_FOUND', 'workflow run not found', 404);
    if (run.status !== 'RUNNING') {
      throw new CampaignError('RUN_NOT_PAUSABLE', `cannot pause run in ${run.status}`, 409);
    }
    const upd = await client.query<RunSummaryRow>(
      `UPDATE workflow_runs
          SET status = 'PAUSED',
              summary = summary || $2::jsonb
        WHERE run_id = $1
        RETURNING *`,
      [runId, JSON.stringify({ pausedReason: reason, pausedAt: new Date().toISOString() })],
    );
    return upd.rows[0]!;
  });
}

export async function resumeRun(
  deps: { pool: Pool; dispatch: DispatchPort },
  runId: string,
): Promise<{ run: Record<string, unknown>; nodes: Array<Record<string, unknown>> }> {
  await withTransaction(deps.pool, async (client) => {
    const locked = await client.query<RunSummaryRow>(
      `SELECT * FROM workflow_runs WHERE run_id = $1 FOR UPDATE`,
      [runId],
    );
    const run = locked.rows[0];
    if (!run) throw new CampaignError('RUN_NOT_FOUND', 'workflow run not found', 404);
    if (run.status !== 'PAUSED' && run.status !== 'RUNNING') {
      throw new CampaignError('RUN_NOT_RESUMABLE', `cannot resume run in ${run.status}`, 409);
    }
    if (run.status === 'PAUSED') {
      await client.query(
        `UPDATE workflow_runs
            SET status = 'RUNNING',
                summary = summary || $2::jsonb
          WHERE run_id = $1`,
        [runId, JSON.stringify({ resumedAt: new Date().toISOString() })],
      );
    }
  });
  const synced = await syncRun(deps, runId);
  if (!synced) throw new CampaignError('RUN_NOT_FOUND', 'workflow run not found', 404);
  return synced;
}

export async function cancelRun(pool: Pool, runId: string, reason = 'owner_cancelled'): Promise<RunSummaryRow> {
  return withTransaction(pool, async (client) => {
    const locked = await client.query<RunSummaryRow>(
      `SELECT * FROM workflow_runs WHERE run_id = $1 FOR UPDATE`,
      [runId],
    );
    const run = locked.rows[0];
    if (!run) throw new CampaignError('RUN_NOT_FOUND', 'workflow run not found', 404);
    if (run.status === 'SUCCEEDED' || run.status === 'FAILED' || run.status === 'CANCELLED') {
      return run;
    }
    await client.query(
      `UPDATE tasks
          SET status = 'CANCELLED', completed_at = NOW()
        WHERE run_id = $1 AND status IN ('QUEUED', 'RUNNING', 'WAITING_ASYNC', 'SUSPENDED_QUOTA', 'SUSPENDED_APPROVAL')`,
      [runId],
    );
    await client.query(
      `UPDATE workflow_nodes
          SET status = 'SKIPPED', ended_at = COALESCE(ended_at, NOW())
        WHERE run_id = $1 AND status IN ('PENDING', 'READY', 'RUNNING')`,
      [runId],
    );
    const upd = await client.query<RunSummaryRow>(
      `UPDATE workflow_runs
          SET status = 'CANCELLED',
              ended_at = NOW(),
              summary = summary || $2::jsonb
        WHERE run_id = $1
        RETURNING *`,
      [runId, JSON.stringify({ cancelledReason: reason, cancelledAt: new Date().toISOString() })],
    );
    return upd.rows[0]!;
  });
}

export async function listRunNodes(pool: Pool, runId: string): Promise<Array<Record<string, unknown>>> {
  const res = await pool.query<Record<string, unknown>>(
    `SELECT node_run_id, run_id, node_id, kind, status, task_id, attempts, output_ref, error, started_at, ended_at
       FROM workflow_nodes
      WHERE run_id = $1
      ORDER BY node_id ASC`,
    [runId],
  );
  return res.rows;
}

export async function listRunOutcomes(
  pool: Pool,
  runId: string,
): Promise<{
  runId: string;
  status: string;
  outcomes: Array<Record<string, unknown>>;
  artifacts: Array<Record<string, unknown>>;
  intents: Array<Record<string, unknown>>;
}> {
  const runRes = await pool.query<RunSummaryRow>(`SELECT * FROM workflow_runs WHERE run_id = $1`, [runId]);
  const run = runRes.rows[0];
  if (!run) throw new CampaignError('RUN_NOT_FOUND', 'workflow run not found', 404);

  const nodes = await pool.query<Record<string, unknown>>(
    `SELECT node_id, kind, status, task_id, output_ref, ended_at
       FROM workflow_nodes
      WHERE run_id = $1 AND status IN ('SUCCEEDED', 'FAILED')
      ORDER BY ended_at ASC NULLS LAST, node_id ASC`,
    [runId],
  );
  const artifacts = await pool.query<Record<string, unknown>>(
    `SELECT d.artifact_uri, d.file_name, d.mime_type, d.byte_size, d.producer_zone_id, d.created_at
       FROM depot_artifacts d
       JOIN tasks t ON t.task_id = d.producer_task_id
      WHERE t.run_id = $1
      ORDER BY d.created_at DESC`,
    [runId],
  );
  const intents = await pool.query<Record<string, unknown>>(
    `SELECT intent_id, business_key, effect_kind, state, receipt_ref, updated_at
       FROM business_intents
      WHERE object_ref LIKE $1
      ORDER BY updated_at DESC`,
    [`run:${runId}%`],
  );
  return {
    runId: run.run_id,
    status: run.status,
    outcomes: nodes.rows,
    artifacts: artifacts.rows,
    intents: intents.rows,
  };
}
