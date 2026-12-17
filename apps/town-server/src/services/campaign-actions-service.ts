/**
 * Campaign validation, start, and merge/cancel-merge actions (V7.2 §04.6 / §16.2 / B07).
 */
import { withTransaction } from '@ai-town/kernel-core';
import { compilePlan, type PlanValidation } from '@ai-town/workflow';
import type { Pool } from 'pg';
import { CampaignError, type CampaignRow } from './campaign-service.js';
import { sha256Json } from './delivery-intent-service.js';

export function validateCampaignPlanGraph(graph: unknown): PlanValidation {
  return compilePlan(graph);
}

export async function startCampaign(
  pool: Pool,
  campaignId: string,
  expectedVersion?: number,
): Promise<CampaignRow> {
  return withTransaction(pool, async (client) => {
    const locked = await client.query<CampaignRow>(
      `SELECT * FROM campaigns WHERE campaign_id = $1 FOR UPDATE`,
      [campaignId],
    );
    const cur = locked.rows[0];
    if (!cur) throw new CampaignError('CAMPAIGN_NOT_FOUND', 'campaign not found', 404);
    if (expectedVersion !== undefined && cur.version !== expectedVersion) {
      throw new CampaignError('VERSION_CONFLICT', 'campaign version mismatch', 409, {
        currentVersion: cur.version,
      });
    }
    if (Number(cur.plan_version) <= 0) {
      throw new CampaignError('CAMPAIGN_NO_PLAN', 'publish a workflow plan before starting campaign', 409);
    }
    if (cur.status === 'CANCELLED' || cur.status === 'COMPLETED') {
      throw new CampaignError('CAMPAIGN_TERMINAL', `cannot start campaign in ${cur.status}`, 409);
    }
    const upd = await client.query<CampaignRow>(
      `UPDATE campaigns
          SET status = 'ACTIVE', version = version + 1, updated_at = NOW()
        WHERE campaign_id = $1
        RETURNING *`,
      [campaignId],
    );
    return upd.rows[0]!;
  });
}

export async function previewCampaignMerge(
  pool: Pool,
  targetCampaignId: string,
  sourceCampaignId: string,
): Promise<{
  targetCampaignId: string;
  sourceCampaignId: string;
  previewDigest: string;
  conflicts: string[];
  activeRunsOnSource: number;
  pendingOutboxOnSource: number;
  historicalEvidenceCount: number;
}> {
  if (targetCampaignId === sourceCampaignId) {
    throw new CampaignError('MERGE_SELF', 'cannot merge a campaign into itself', 400);
  }
  const res = await pool.query<CampaignRow>(
    `SELECT * FROM campaigns WHERE campaign_id = ANY($1::uuid[])`,
    [[targetCampaignId, sourceCampaignId]],
  );
  const target = res.rows.find((r) => r.campaign_id === targetCampaignId);
  const source = res.rows.find((r) => r.campaign_id === sourceCampaignId);
  if (!target || !source) {
    throw new CampaignError('CAMPAIGN_NOT_FOUND', 'target or source campaign not found', 404);
  }
  const runsRes = await pool.query<{ cnt: string }>(
    `SELECT COUNT(*)::text AS cnt FROM workflow_runs WHERE campaign_id = $1 AND status IN ('RUNNING', 'PAUSED')`,
    [sourceCampaignId],
  );
  const outboxRes = await pool.query<{ cnt: string }>(
    `SELECT COUNT(*)::text AS cnt FROM delivery_outbox
      WHERE state IN ('PENDING', 'SENT', 'UNKNOWN')
        AND payload_ref LIKE $1`,
    [`%${sourceCampaignId}%`],
  );
  const tasksRes = await pool.query<{ cnt: string }>(
    `SELECT COUNT(*)::text AS cnt FROM tasks WHERE campaign_id = $1 AND status = 'COMPLETED'`,
    [sourceCampaignId],
  );

  const conflicts: string[] = [];
  if (target.owner_agent_id && source.owner_agent_id && target.owner_agent_id !== source.owner_agent_id) {
    conflicts.push(`owner mismatch: ${target.owner_agent_id} vs ${source.owner_agent_id}`);
  }
  if (target.overlap_policy !== source.overlap_policy) {
    conflicts.push(`overlapPolicy mismatch: ${target.overlap_policy} vs ${source.overlap_policy}`);
  }
  const activeRunsOnSource = Number(runsRes.rows[0]?.cnt ?? 0);
  const pendingOutboxOnSource = Number(outboxRes.rows[0]?.cnt ?? 0);
  const historicalEvidenceCount = Number(tasksRes.rows[0]?.cnt ?? 0);
  const previewDigest = sha256Json({
    targetCampaignId,
    targetVersion: target.version,
    sourceCampaignId,
    sourceVersion: source.version,
    activeRunsOnSource,
  });

  await pool.query(
    `UPDATE campaigns SET merge_preview = $2::jsonb, updated_at = NOW() WHERE campaign_id = $1`,
    [
      targetCampaignId,
      JSON.stringify({ sourceCampaignId, previewDigest, conflicts, createdAt: new Date().toISOString() }),
    ],
  );

  return {
    targetCampaignId,
    sourceCampaignId,
    previewDigest,
    conflicts,
    activeRunsOnSource,
    pendingOutboxOnSource,
    historicalEvidenceCount,
  };
}

export async function mergeCampaigns(
  pool: Pool,
  targetCampaignId: string,
  input: {
    readonly sourceCampaignId: string;
    readonly previewDigest?: string;
    readonly expectedVersion?: number;
  },
): Promise<{ target: CampaignRow; source: CampaignRow }> {
  return withTransaction(pool, async (client) => {
    const locked = await client.query<CampaignRow & { merge_preview: Record<string, unknown> | null }>(
      `SELECT * FROM campaigns WHERE campaign_id = ANY($1::uuid[]) ORDER BY campaign_id FOR UPDATE`,
      [[targetCampaignId, input.sourceCampaignId]],
    );
    const target = locked.rows.find((r) => r.campaign_id === targetCampaignId);
    const source = locked.rows.find((r) => r.campaign_id === input.sourceCampaignId);
    if (!target || !source) {
      throw new CampaignError('CAMPAIGN_NOT_FOUND', 'target or source campaign not found', 404);
    }
    if (input.expectedVersion !== undefined && target.version !== input.expectedVersion) {
      throw new CampaignError('VERSION_CONFLICT', 'target campaign version mismatch', 409, {
        currentVersion: target.version,
      });
    }
    if (
      input.previewDigest &&
      target.merge_preview?.['previewDigest'] &&
      target.merge_preview['previewDigest'] !== input.previewDigest
    ) {
      throw new CampaignError('MERGE_PREVIEW_STALE', 'merge preview digest is stale', 412);
    }

    // Cancel pending expected runs & pause source without deleting historical evidence (B07).
    await client.query(
      `UPDATE expected_runs SET status = 'SKIPPED', updated_at = NOW()
        WHERE campaign_id = $1 AND status = 'PENDING'`,
      [source.campaign_id],
    );
    await client.query(
      `UPDATE agent_schedules SET enabled = FALSE WHERE campaign_id = $1`,
      [source.campaign_id],
    );
    const updSource = await client.query<CampaignRow>(
      `UPDATE campaigns
          SET status = 'MERGED',
              merged_into_campaign_id = $2,
              closed_reason = $3,
              version = version + 1,
              updated_at = NOW()
        WHERE campaign_id = $1
        RETURNING *`,
      [source.campaign_id, target.campaign_id, `merged_into:${target.campaign_id}`],
    );
    const updTarget = await client.query<CampaignRow>(
      `UPDATE campaigns
          SET merge_preview = NULL,
              version = version + 1,
              updated_at = NOW()
        WHERE campaign_id = $1
        RETURNING *`,
      [target.campaign_id],
    );
    return { target: updTarget.rows[0]!, source: updSource.rows[0]! };
  });
}

export async function cancelCampaignMerge(
  pool: Pool,
  targetCampaignId: string,
): Promise<{ ok: boolean; campaignId: string }> {
  const res = await pool.query(
    `UPDATE campaigns SET merge_preview = NULL, updated_at = NOW() WHERE campaign_id = $1 RETURNING campaign_id`,
    [targetCampaignId],
  );
  if (!res.rows[0]) throw new CampaignError('CAMPAIGN_NOT_FOUND', 'campaign not found', 404);
  return { ok: true, campaignId: targetCampaignId };
}
