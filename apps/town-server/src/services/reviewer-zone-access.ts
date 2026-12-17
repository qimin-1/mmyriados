/**
 * Rejects a reviewer who cannot hold INSPECTION on the task's target zone.
 *
 * The reviewer runner probes the zone through the gateway, and the gateway is
 * the authority on INSPECTION; a task created with a reviewer that the gateway
 * will refuse therefore parks in VERIFY_PENDING with nothing to act on. Check
 * the same policy at creation time so the caller gets a clear refusal instead
 * of a stuck task.
 */
import type { Pool } from 'pg';
import type { AgentRole } from '@ai-town/shared-types';
import { canAccessPlane } from '@ai-town/zone-gateway';

export type ReviewerAccessResult =
  | { readonly ok: true }
  | { readonly ok: false; readonly status: 400 | 403; readonly error: string; readonly message: string };

export async function validateReviewerZoneAccess(
  pool: Pool,
  targetZoneId: string,
  reviewerAgentId: string | null | undefined,
): Promise<ReviewerAccessResult> {
  if (!reviewerAgentId) return { ok: true };
  const res = await pool.query<{ role: string; home_zone_id: string | null; archived_at: string | null }>(
    'SELECT role, home_zone_id, archived_at FROM agents WHERE agent_id = $1',
    [reviewerAgentId],
  );
  const row = res.rows[0];
  if (!row) {
    return {
      ok: false,
      status: 400,
      error: 'REVIEWER_NOT_FOUND',
      message: `reviewer ${reviewerAgentId} does not exist`,
    };
  }
  if (row.archived_at) {
    return {
      ok: false,
      status: 400,
      error: 'REVIEWER_ARCHIVED',
      message: `reviewer ${reviewerAgentId} is archived`,
    };
  }
  const decision = canAccessPlane(
    row.role as AgentRole,
    'INSPECTION',
    row.home_zone_id ?? '',
    targetZoneId,
  );
  if (!decision.allowed) {
    return {
      ok: false,
      status: 403,
      error: 'REVIEWER_INSPECTION_DENIED',
      message: decision.reason,
    };
  }
  return { ok: true };
}
