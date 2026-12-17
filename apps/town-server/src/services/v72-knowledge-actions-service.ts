/**
 * Real domain actions for playbooks, knowledge docs/memories, skills hunt, nexus, and archives.
 */
import path from 'node:path';
import type { Pool } from 'pg';
import { discoverSkillCandidates } from './skill-discovery.js';
import { createFeedReader } from './skill-feed-reader.js';
import { locateCommonCause } from './nexus-traffic.js';
import { recordRevisionHistory } from './governance-service.js';
import { linkDossierEvent, recordMaterialUsage } from './runtime-leases-service.js';
import type { TownServerContext } from '../context.js';

export async function runSkillHuntAction(ctx: TownServerContext, goal?: string): Promise<Record<string, unknown>> {
  if (ctx.skillHunt) {
    const res = await ctx.skillHunt.huntNow().catch(() => null);
    if (res) {
      return { status: 'COMPLETED', goal: goal ?? null, ...res };
    }
  }
  const rawFeeds = await ctx.configStore.getValue('skill_hub.feed_urls').catch(() => []);
  const feedUrls = Array.isArray(rawFeeds) ? rawFeeds.filter((u): u is string => typeof u === 'string' && u.trim().length > 0) : [];
  const candidates = await discoverSkillCandidates({
    inboxDir: path.join(ctx.dataDir, 'skills-arsenal', 'inbox'),
    feedUrls,
    readFeed: createFeedReader({}),
  }).catch(() => []);
  return {
    status: 'COMPLETED',
    goal: goal ?? null,
    discoveredCount: candidates.length,
    candidates: candidates.map((c) => c.skillId),
  };
}

export async function executePlaybookAction(
  pool: Pool,
  id: string,
  action: 'pin' | 'unpin' | 'merge' | 'correct-score' | 'retest' | 'review' | 'rollback',
  body: Record<string, unknown>,
  actor: string,
): Promise<{ statusCode: number; payload: Record<string, unknown> }> {
  const curRes = await pool.query<Record<string, unknown>>(`SELECT * FROM experience_playbooks WHERE playbook_id = $1::uuid`, [id]);
  const cur = curRes.rows[0];
  if (!cur) return { statusCode: 404, payload: { error: 'NOT_FOUND' } };

  if (action === 'pin' || action === 'unpin') {
    const upd = await pool.query<Record<string, unknown>>(
      `UPDATE experience_playbooks SET is_pinned_iron_law = $2, revision = revision + 1, updated_at = NOW() WHERE playbook_id = $1::uuid RETURNING *`,
      [id, action === 'pin'],
    );
    return { statusCode: 200, payload: { playbook: upd.rows[0], action } };
  }

  if (action === 'correct-score') {
    const taskId = typeof body['taskId'] === 'string' ? body['taskId'] : null;
    const attempt = typeof body['attempt'] === 'number' ? body['attempt'] : 1;
    if (taskId) {
      const prior = await pool.query<{ settled_at: string | null }>(
        `SELECT settled_at FROM material_usage WHERE task_id = $1::uuid AND attempt = $2 AND material_ref = $3`,
        [taskId, attempt, `playbook:${id}`],
      ).catch(() => ({ rows: [] as Array<{ settled_at: string | null }> }));
      if (prior.rows[0]?.settled_at) {
        return { statusCode: 200, payload: { playbook: cur, deduplicated: true, reason: 'ALREADY_PENALIZED_THIS_ATTEMPT' } };
      }
      await recordMaterialUsage(pool, { taskId, attempt, materialRef: `playbook:${id}`, materialRev: Number(cur['revision'] ?? 1), injected: true, applied: true });
      await pool.query(
        `UPDATE material_usage SET outcome = 'REOPENED', score_delta = $4, settled_at = NOW() WHERE task_id = $1::uuid AND attempt = $2 AND material_ref = $3`,
        [taskId, attempt, `playbook:${id}`, Number(body['delta'] ?? -0.2)],
      ).catch(() => undefined);
    }
    const curScore = Number(cur['confidence_score'] ?? 0.7);
    const delta = typeof body['delta'] === 'number' ? body['delta'] : -0.2;
    const score = typeof body['score'] === 'number' ? body['score'] : Math.max(0, Math.min(1, Number((curScore + delta).toFixed(2))));
    const nextStatus = score <= 0.3 ? 'NEEDS_REVIEW' : String(cur['status'] ?? 'ACTIVE');
    const upd = await pool.query<Record<string, unknown>>(
      `UPDATE experience_playbooks SET confidence_score = $2, status = $3, revision = revision + 1, updated_at = NOW() WHERE playbook_id = $1::uuid RETURNING *`,
      [id, score, nextStatus],
    );
    await recordRevisionHistory(pool, {
      objectRef: `playbook:${id}`,
      rev: Number(upd.rows[0]?.['revision'] ?? 1),
      diff: { scoreBefore: curScore, scoreAfter: score, status: nextStatus },
      snapshot: upd.rows[0] ?? {},
      actorRef: actor,
      reason: 'correct_score',
    }).catch(() => undefined);
    return { statusCode: 200, payload: { playbook: upd.rows[0], action } };
  }

  if (action === 'merge') {
    const targetRef = typeof body['targetRef'] === 'string' ? body['targetRef'].trim() : '';
    if (!targetRef) return { statusCode: 400, payload: { error: 'TARGET_REF_REQUIRED' } };
    const upd = await pool.query<Record<string, unknown>>(
      `UPDATE experience_playbooks SET status = 'MERGED', source_ref = $2, revision = revision + 1, updated_at = NOW() WHERE playbook_id = $1::uuid RETURNING *`,
      [id, `merged:${targetRef}`],
    );
    return { statusCode: 200, payload: { playbook: upd.rows[0], mergedInto: targetRef, action } };
  }

  if (action === 'rollback') {
    const revRes = await pool.query<{ snapshot: Record<string, unknown> }>(
      `SELECT snapshot FROM revision_history WHERE object_ref = $1 ORDER BY rev DESC LIMIT 1 OFFSET 1`,
      [`playbook:${id}`],
    );
    const prev = revRes.rows[0]?.snapshot;
    const prevScore = typeof prev?.['confidence_score'] === 'number' ? prev['confidence_score'] : 0.7;
    const upd = await pool.query<Record<string, unknown>>(
      `UPDATE experience_playbooks SET confidence_score = $2, status = 'ACTIVE', revision = revision + 1, updated_at = NOW() WHERE playbook_id = $1::uuid RETURNING *`,
      [id, prevScore],
    );
    return { statusCode: 200, payload: { playbook: upd.rows[0], action, rolledBack: Boolean(prev) } };
  }

  const nextStatus = action === 'review' && body['verdict'] === 'REJECT' ? 'DEPRECATED' : 'ACTIVE';
  const upd = await pool.query<Record<string, unknown>>(
    `UPDATE experience_playbooks SET status = $2, revision = revision + 1, updated_at = NOW() WHERE playbook_id = $1::uuid RETURNING *`,
    [id, nextStatus],
  );
  return { statusCode: 200, payload: { playbook: upd.rows[0], action } };
}

export async function executeNexusAction(
  ctx: TownServerContext,
  action: 'confirm-relation' | 'mark-unrelated' | 'diagnose',
  body: Record<string, unknown>,
  actor: string,
): Promise<Record<string, unknown>> {
  const edgeId = typeof body['edgeId'] === 'string' ? body['edgeId'] : null;
  if (edgeId && action === 'confirm-relation') {
    const upd = await ctx.pool.query<Record<string, unknown>>(
      `UPDATE nexus_edges SET verified_by = $2, confidence = LEAST(1.0, COALESCE(confidence, 0.5) + 0.25), version = version + 1 WHERE edge_id = $1::uuid RETURNING *`,
      [edgeId, actor],
    );
    return { action, ok: true, edge: upd.rows[0] ?? null };
  }
  if (edgeId && action === 'mark-unrelated') {
    const upd = await ctx.pool.query<Record<string, unknown>>(
      `UPDATE nexus_edges SET confidence = 0, valid_until = NOW(), verified_by = $2, version = version + 1 WHERE edge_id = $1::uuid RETURNING *`,
      [edgeId, actor],
    );
    return { action, ok: true, edge: upd.rows[0] ?? null };
  }
  const nodeIds = Array.isArray(body['nodeIds'])
    ? body['nodeIds'].map(String)
    : typeof body['targetRef'] === 'string'
      ? [body['targetRef']]
      : [];
  const common = await locateCommonCause({ pool: ctx.pool, nexus: ctx.nexus, wsHub: ctx.wsHub }, nodeIds).catch(() => ({
    failingZones: nodeIds,
    commonCauses: [],
    matches: [],
  }));
  return { action, ok: true, edgeId, diagnosis: common };
}

export async function createArchiveCorrection(
  pool: Pool,
  scrubber: TownServerContext['scrubber'],
  actor: string,
  body: Record<string, unknown>,
): Promise<{ statusCode: number; payload: Record<string, unknown> }> {
  const correctionOf = Number(body['correctionOf'] ?? body['eventId'] ?? 0);
  const summaryText = String(body['summary'] ?? body['content'] ?? '').trim();
  if (!correctionOf || !summaryText) return { statusCode: 400, payload: { error: 'correctionOf and summary required' } };
  const ins = await pool.query<Record<string, unknown>>(
    `INSERT INTO archive_events (event_category, source_id, summary_text, payload_json, correction_of)
     VALUES ('ARCHIVE_CORRECTION', $1, $2, $3::jsonb, $4::bigint) RETURNING *`,
    [actor, scrubber.scrub(summaryText), JSON.stringify(body), correctionOf],
  );
  const ev = ins.rows[0]!;
  if (typeof body['dossierId'] === 'string' && body['dossierId']) {
    await linkDossierEvent(pool, { dossierId: body['dossierId'], eventId: String(ev['event_id']), relation: 'CORRECTION' });
  }
  return { statusCode: 201, payload: { event: ev } };
}
