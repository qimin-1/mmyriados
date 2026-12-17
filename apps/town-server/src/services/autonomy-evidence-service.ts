/**
 * Input snapshots (D94), resource conflicts (D97), verification evidence (D50),
 * task history (D46), and action journal (D49).
 *
 * Closes T77 (cutoff freeze + anti-backflow + append-only correction),
 * T78 (fact_rev lock protecting manual edits), and T64 (revision-bound review evidence).
 */
import crypto from 'node:crypto';
import { withTransaction } from '@ai-town/kernel-core';
import type { Pool, PoolClient } from 'pg';
import { CoordinationError } from './autonomy-coordination-service.js';
import { sha256Json } from './delivery-intent-service.js';

export interface SnapshotInputCandidate {
  readonly sourceKey: string;
  readonly artifactUri?: string;
  readonly digest?: string;
  readonly confirmedAt: string;
  readonly completed?: boolean;
  readonly isRunOutput?: boolean;
}

export interface SnapshotItemRecord {
  readonly sourceKey: string;
  readonly artifactUri: string | null;
  readonly digest: string;
  readonly confirmedAt: string;
  readonly decision: 'INCLUDED' | 'EXCLUDED_LATE' | 'EXCLUDED_BACKFLOW' | 'EXCLUDED_INCOMPLETE' | 'EXCLUDED_DUPLICATE';
  readonly reason: string;
}

export interface InputSnapshotRow {
  readonly snapshot_id: string;
  readonly run_id: string | null;
  readonly node_key: string;
  readonly snapshot_rev: string | number;
  readonly source_policy: Record<string, unknown>;
  readonly window_start: Date;
  readonly window_end: Date;
  readonly frozen_at: Date;
  readonly item_manifest_ref: string;
  readonly items_json: SnapshotItemRecord[];
  readonly manifest_digest: string;
  readonly counts: Record<string, number>;
  readonly previous_id: string | null;
  readonly version: string | number;
  readonly created_at: Date;
}

export interface ResourceConflictRow {
  readonly conflict_id: string;
  readonly resource_key: string;
  readonly scope_key: string;
  readonly fact_rev: string;
  readonly contenders: Array<Record<string, unknown>>;
  readonly observed_digest: string;
  readonly owner_ref: string;
  readonly state: string;
  readonly resolution: Record<string, unknown> | null;
  readonly decision_id: string | null;
  readonly checked_at: Date;
  readonly review_at: Date;
  readonly version: string | number;
  readonly created_at: Date;
  readonly updated_at: Date;
}

export interface ReviewEvidenceRow {
  readonly evidence_id: string;
  readonly task_id: string;
  readonly attempt: number;
  readonly reviewer_kind: 'AGENT' | 'RULE' | 'OWNER';
  readonly reviewer_ref: string;
  readonly reviewer_id: string | null;
  readonly task_rev: string | number;
  readonly release_id: string | null;
  readonly step_seq: number;
  readonly criteria_hash: string;
  readonly subject_kind: string;
  readonly subject_hash: string;
  readonly artifact_hash: string | null;
  readonly outcome: Record<string, unknown>;
  readonly result_hash: string;
  readonly signature_ref: string;
  readonly issued_at: Date;
  readonly expires_at: Date;
  readonly consumed_at: Date | null;
}

export function classifySnapshotCandidates(
  candidates: readonly SnapshotInputCandidate[],
  windowEnd: Date,
): { items: SnapshotItemRecord[]; counts: Record<string, number> } {
  const seenSources = new Set<string>();
  const items: SnapshotItemRecord[] = [];
  const counts: Record<string, number> = {
    total: candidates.length,
    included: 0,
    excludedLate: 0,
    excludedBackflow: 0,
    excludedIncomplete: 0,
    excludedDuplicate: 0,
  };

  for (const c of candidates) {
    const digest = c.digest ?? sha256Json({ sourceKey: c.sourceKey, artifactUri: c.artifactUri ?? null });
    if (c.isRunOutput) {
      counts['excludedBackflow'] = (counts['excludedBackflow'] ?? 0) + 1;
      items.push({
        sourceKey: c.sourceKey,
        artifactUri: c.artifactUri ?? null,
        digest,
        confirmedAt: c.confirmedAt,
        decision: 'EXCLUDED_BACKFLOW',
        reason: 'output from current/prior run cannot re-enter as input',
      });
      continue;
    }
    if (c.completed === false) {
      counts['excludedIncomplete'] = (counts['excludedIncomplete'] ?? 0) + 1;
      items.push({
        sourceKey: c.sourceKey,
        artifactUri: c.artifactUri ?? null,
        digest,
        confirmedAt: c.confirmedAt,
        decision: 'EXCLUDED_INCOMPLETE',
        reason: 'upload or production not completed before freeze',
      });
      continue;
    }
    const confirmedMs = new Date(c.confirmedAt).getTime();
    if (!Number.isFinite(confirmedMs) || confirmedMs >= windowEnd.getTime()) {
      counts['excludedLate'] = (counts['excludedLate'] ?? 0) + 1;
      items.push({
        sourceKey: c.sourceKey,
        artifactUri: c.artifactUri ?? null,
        digest,
        confirmedAt: c.confirmedAt,
        decision: 'EXCLUDED_LATE',
        reason: 'confirmed at or after cutoff; deferred to next period',
      });
      continue;
    }
    if (seenSources.has(c.sourceKey)) {
      counts['excludedDuplicate'] = (counts['excludedDuplicate'] ?? 0) + 1;
      items.push({
        sourceKey: c.sourceKey,
        artifactUri: c.artifactUri ?? null,
        digest,
        confirmedAt: c.confirmedAt,
        decision: 'EXCLUDED_DUPLICATE',
        reason: 'duplicate sourceKey in same period',
      });
      continue;
    }
    seenSources.add(c.sourceKey);
    counts['included'] = (counts['included'] ?? 0) + 1;
    items.push({
      sourceKey: c.sourceKey,
      artifactUri: c.artifactUri ?? null,
      digest,
      confirmedAt: c.confirmedAt,
      decision: 'INCLUDED',
      reason: 'confirmed strictly before cutoff',
    });
  }
  return { items, counts };
}

export async function freezeInputSnapshot(
  pool: Pool,
  input: {
    readonly runId?: string | null;
    readonly nodeKey: string;
    readonly windowStart: Date;
    readonly windowEnd: Date;
    readonly sourcePolicy?: Record<string, unknown>;
    readonly candidates: readonly SnapshotInputCandidate[];
  },
): Promise<InputSnapshotRow> {
  return withTransaction(pool, async (client) => {
    const revRes = await client.query<{ max_rev: string | null }>(
      `SELECT MAX(snapshot_rev)::text AS max_rev
         FROM input_snapshots
        WHERE run_id IS NOT DISTINCT FROM $1 AND node_key = $2`,
      [input.runId ?? null, input.nodeKey],
    );
    const nextRev = Number(revRes.rows[0]?.max_rev ?? 0) + 1;
    const { items, counts } = classifySnapshotCandidates(input.candidates, input.windowEnd);
    const manifestDigest = sha256Json(items);
    const ins = await client.query<InputSnapshotRow>(
      `INSERT INTO input_snapshots
         (run_id, node_key, snapshot_rev, source_policy, window_start, window_end,
          item_manifest_ref, items_json, manifest_digest, counts)
       VALUES ($1, $2, $3, $4::jsonb, $5, $6, $7, $8::jsonb, $9, $10::jsonb)
       RETURNING *`,
      [
        input.runId ?? null,
        input.nodeKey,
        nextRev,
        JSON.stringify(input.sourcePolicy ?? {}),
        input.windowStart.toISOString(),
        input.windowEnd.toISOString(),
        `manifest:${input.nodeKey}:rev:${nextRev}`,
        JSON.stringify(items),
        manifestDigest,
        JSON.stringify(counts),
      ],
    );
    return ins.rows[0]!;
  });
}

export async function listInputSnapshots(
  pool: Pool,
  filters: { runId?: string; nodeKey?: string; limit?: number } = {},
): Promise<InputSnapshotRow[]> {
  const conds: string[] = [];
  const params: unknown[] = [];
  if (filters.runId) {
    params.push(filters.runId);
    conds.push(`run_id = $${params.length}`);
  }
  if (filters.nodeKey) {
    params.push(filters.nodeKey);
    conds.push(`node_key = $${params.length}`);
  }
  const limit = Math.min(100, Math.max(1, Number(filters.limit ?? 50)));
  params.push(limit);
  const where = conds.length > 0 ? `WHERE ${conds.join(' AND ')}` : '';
  const res = await pool.query<InputSnapshotRow>(
    `SELECT * FROM input_snapshots ${where} ORDER BY frozen_at DESC, snapshot_rev DESC LIMIT $${params.length}`,
    params,
  );
  return res.rows;
}

export async function getInputSnapshot(pool: Pool, snapshotId: string): Promise<InputSnapshotRow | null> {
  const res = await pool.query<InputSnapshotRow>(
    `SELECT * FROM input_snapshots WHERE snapshot_id = $1`,
    [snapshotId],
  );
  return res.rows[0] ?? null;
}

export async function previewSnapshotCorrection(
  pool: Pool,
  snapshotId: string,
  candidates: readonly SnapshotInputCandidate[],
): Promise<{
  previousSnapshotId: string;
  previousRev: number;
  nextRev: number;
  previewDigest: string;
  items: SnapshotItemRecord[];
  counts: Record<string, number>;
}> {
  const prev = await getInputSnapshot(pool, snapshotId);
  if (!prev) throw new CoordinationError('SNAPSHOT_NOT_FOUND', 'input snapshot not found', 404);
  const { items, counts } = classifySnapshotCandidates(candidates, new Date(prev.window_end));
  return {
    previousSnapshotId: prev.snapshot_id,
    previousRev: Number(prev.snapshot_rev),
    nextRev: Number(prev.snapshot_rev) + 1,
    previewDigest: sha256Json({ previousId: prev.snapshot_id, items }),
    items,
    counts,
  };
}

export async function correctInputSnapshot(
  pool: Pool,
  snapshotId: string,
  input: {
    readonly candidates: readonly SnapshotInputCandidate[];
    readonly reason: string;
    readonly previewDigest?: string;
  },
): Promise<InputSnapshotRow> {
  return withTransaction(pool, async (client) => {
    const locked = await client.query<InputSnapshotRow>(
      `SELECT * FROM input_snapshots WHERE snapshot_id = $1 FOR UPDATE`,
      [snapshotId],
    );
    const prev = locked.rows[0];
    if (!prev) throw new CoordinationError('SNAPSHOT_NOT_FOUND', 'input snapshot not found', 404);
    const { items, counts } = classifySnapshotCandidates(input.candidates, new Date(prev.window_end));
    const expectedDigest = sha256Json({ previousId: prev.snapshot_id, items });
    if (input.previewDigest && input.previewDigest !== expectedDigest) {
      throw new CoordinationError('PREVIEW_MISMATCH', 'correction previewDigest does not match', 412);
    }
    const maxRes = await client.query<{ max_rev: string }>(
      `SELECT MAX(snapshot_rev)::text AS max_rev
         FROM input_snapshots
        WHERE run_id IS NOT DISTINCT FROM $1 AND node_key = $2`,
      [prev.run_id, prev.node_key],
    );
    const nextRev = Number(maxRes.rows[0]?.max_rev ?? prev.snapshot_rev) + 1;
    const ins = await client.query<InputSnapshotRow>(
      `INSERT INTO input_snapshots
         (run_id, node_key, snapshot_rev, source_policy, window_start, window_end,
          item_manifest_ref, items_json, manifest_digest, counts, previous_id)
       VALUES ($1, $2, $3, $4::jsonb, $5, $6, $7, $8::jsonb, $9, $10::jsonb, $11)
       RETURNING *`,
      [
        prev.run_id,
        prev.node_key,
        nextRev,
        JSON.stringify({ ...prev.source_policy, correctionReason: input.reason }),
        new Date(prev.window_start).toISOString(),
        new Date(prev.window_end).toISOString(),
        `manifest:${prev.node_key}:rev:${nextRev}`,
        JSON.stringify(items),
        sha256Json(items),
        JSON.stringify(counts),
        prev.snapshot_id,
      ],
    );
    return ins.rows[0]!;
  });
}

export async function createOrGetConflict(
  pool: Pool,
  input: {
    readonly resourceKey: string;
    readonly scopeKey: string;
    readonly factRev: string;
    readonly contenders: Array<Record<string, unknown>>;
    readonly ownerRef?: string;
  },
): Promise<ResourceConflictRow> {
  const digest = sha256Json({ resourceKey: input.resourceKey, factRev: input.factRev, contenders: input.contenders });
  const res = await pool.query<ResourceConflictRow>(
    `INSERT INTO resource_conflicts
       (resource_key, scope_key, fact_rev, contenders, observed_digest, owner_ref)
     VALUES ($1, $2, $3, $4::jsonb, $5, $6)
     ON CONFLICT (resource_key, scope_key, fact_rev) DO UPDATE
       SET updated_at = resource_conflicts.updated_at
     RETURNING *`,
    [
      input.resourceKey,
      input.scopeKey,
      input.factRev,
      JSON.stringify(input.contenders),
      digest,
      input.ownerRef ?? '',
    ],
  );
  return res.rows[0]!;
}

export async function listResourceConflicts(
  pool: Pool,
  filters: { state?: string; resourceKey?: string; limit?: number } = {},
): Promise<ResourceConflictRow[]> {
  const conds: string[] = [];
  const params: unknown[] = [];
  if (filters.state) {
    params.push(filters.state);
    conds.push(`state = $${params.length}`);
  }
  if (filters.resourceKey) {
    params.push(filters.resourceKey);
    conds.push(`resource_key = $${params.length}`);
  }
  const limit = Math.min(100, Math.max(1, Number(filters.limit ?? 50)));
  params.push(limit);
  const where = conds.length > 0 ? `WHERE ${conds.join(' AND ')}` : '';
  const res = await pool.query<ResourceConflictRow>(
    `SELECT * FROM resource_conflicts ${where} ORDER BY checked_at DESC LIMIT $${params.length}`,
    params,
  );
  return res.rows;
}

export async function previewResourceConflict(
  pool: Pool,
  conflictId: string,
): Promise<{ conflict: ResourceConflictRow; previewDigest: string; canAutoResolve: boolean }> {
  const res = await pool.query<ResourceConflictRow>(
    `SELECT * FROM resource_conflicts WHERE conflict_id = $1`,
    [conflictId],
  );
  const row = res.rows[0];
  if (!row) throw new CoordinationError('CONFLICT_NOT_FOUND', 'resource conflict not found', 404);
  return {
    conflict: row,
    previewDigest: sha256Json({ conflictId: row.conflict_id, factRev: row.fact_rev, version: row.version }),
    canAutoResolve: false,
  };
}

export async function resolveResourceConflict(
  pool: Pool,
  conflictId: string,
  input: {
    readonly selectedAction: Record<string, unknown>;
    readonly currentFactRev: string;
    readonly expectedVersion?: number;
    readonly authorizationRef?: string;
  },
): Promise<ResourceConflictRow> {
  return withTransaction(pool, async (client) => {
    const locked = await client.query<ResourceConflictRow>(
      `SELECT * FROM resource_conflicts WHERE conflict_id = $1 FOR UPDATE`,
      [conflictId],
    );
    const cur = locked.rows[0];
    if (!cur) throw new CoordinationError('CONFLICT_NOT_FOUND', 'resource conflict not found', 404);
    if (input.expectedVersion !== undefined && Number(cur.version) !== input.expectedVersion) {
      throw new CoordinationError('VERSION_CONFLICT', 'conflict version mismatch', 409, {
        currentVersion: Number(cur.version),
      });
    }
    if (cur.fact_rev !== input.currentFactRev) {
      // T78: manual edit changed the underlying fact_rev; mark STALE and reject old selection.
      await client.query(
        `UPDATE resource_conflicts SET state = 'STALE', version = version + 1, updated_at = NOW() WHERE conflict_id = $1`,
        [conflictId],
      );
      throw new CoordinationError(
        'CONFLICT_FACT_STALE',
        'resource fact changed after preview; stale choice rejected',
        412,
        { expectedFactRev: cur.fact_rev, currentFactRev: input.currentFactRev },
      );
    }
    if (cur.state !== 'OPEN' && cur.state !== 'CHECKING') {
      throw new CoordinationError('CONFLICT_NOT_OPEN', `conflict is ${cur.state}`, 409);
    }
    const upd = await client.query<ResourceConflictRow>(
      `UPDATE resource_conflicts
          SET state = 'RESOLVED',
              resolution = $2::jsonb,
              version = version + 1,
              updated_at = NOW()
        WHERE conflict_id = $1
        RETURNING *`,
      [
        conflictId,
        JSON.stringify({
          selectedAction: input.selectedAction,
          authorizationRef: input.authorizationRef ?? null,
          resolvedAt: new Date().toISOString(),
        }),
      ],
    );
    return upd.rows[0]!;
  });
}

export async function recheckResourceConflict(
  pool: Pool,
  conflictId: string,
  observedFactRev?: string,
): Promise<ResourceConflictRow> {
  return withTransaction(pool, async (client) => {
    const locked = await client.query<ResourceConflictRow>(
      `SELECT * FROM resource_conflicts WHERE conflict_id = $1 FOR UPDATE`,
      [conflictId],
    );
    const cur = locked.rows[0];
    if (!cur) throw new CoordinationError('CONFLICT_NOT_FOUND', 'resource conflict not found', 404);
    const nextState =
      observedFactRev && observedFactRev !== cur.fact_rev && cur.state !== 'RESOLVED'
        ? 'STALE'
        : cur.state;
    const upd = await client.query<ResourceConflictRow>(
      `UPDATE resource_conflicts
          SET state = $2::varchar,
              checked_at = NOW(),
              version = version + 1,
              updated_at = NOW()
        WHERE conflict_id = $1
        RETURNING *`,
      [conflictId, nextState],
    );
    return upd.rows[0]!;
  });
}

export async function issueReviewEvidence(
  db: Pool | PoolClient,
  input: {
    readonly taskId: string;
    readonly attempt?: number;
    readonly reviewerKind: 'AGENT' | 'RULE' | 'OWNER';
    readonly reviewerRef: string;
    readonly reviewerId?: string | null;
    readonly taskRev: number;
    readonly criteria: unknown;
    readonly subjectKind: string;
    readonly subjectPayload: unknown;
    readonly artifactHash?: string | null;
    readonly outcome: Record<string, unknown>;
    readonly ttlSeconds?: number;
  },
): Promise<ReviewEvidenceRow> {
  const criteriaHash = sha256Json(input.criteria);
  const subjectHash = sha256Json(input.subjectPayload);
  const resultHash = sha256Json(input.outcome);
  const ttlMs = Math.max(60, input.ttlSeconds ?? 3600) * 1000;
  const expiresAt = new Date(Date.now() + ttlMs);
  const sig = crypto.randomUUID();
  const res = await db.query<ReviewEvidenceRow>(
    `INSERT INTO review_evidence
       (task_id, attempt, reviewer_kind, reviewer_ref, reviewer_id, task_rev,
        criteria_hash, subject_kind, subject_hash, artifact_hash, outcome,
        result_hash, signature_ref, expires_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11::jsonb, $12, $13, $14)
     RETURNING *`,
    [
      input.taskId,
      input.attempt ?? 1,
      input.reviewerKind,
      input.reviewerRef,
      input.reviewerId ?? null,
      input.taskRev,
      criteriaHash,
      input.subjectKind,
      subjectHash,
      input.artifactHash ?? null,
      JSON.stringify(input.outcome),
      resultHash,
      sig,
      expiresAt.toISOString(),
    ],
  );
  return res.rows[0]!;
}

export async function consumeReviewEvidence(
  pool: Pool,
  evidenceId: string,
  expected: {
    readonly taskRev: number;
    readonly criteriaHash: string;
    readonly subjectHash: string;
    readonly now?: Date;
  },
): Promise<ReviewEvidenceRow> {
  const now = expected.now ?? new Date();
  return withTransaction(pool, async (client) => {
    const locked = await client.query<ReviewEvidenceRow>(
      `SELECT * FROM review_evidence WHERE evidence_id = $1 FOR UPDATE`,
      [evidenceId],
    );
    const ev = locked.rows[0];
    if (!ev) throw new CoordinationError('EVIDENCE_NOT_FOUND', 'review evidence not found', 404);
    if (ev.consumed_at) {
      throw new CoordinationError('EVIDENCE_ALREADY_CONSUMED', 'review evidence is single-use', 409);
    }
    if (new Date(ev.expires_at) <= now) {
      throw new CoordinationError('EVIDENCE_EXPIRED', 'review evidence has expired; re-verify', 409);
    }
    if (
      Number(ev.task_rev) !== expected.taskRev ||
      ev.criteria_hash !== expected.criteriaHash ||
      ev.subject_hash !== expected.subjectHash
    ) {
      throw new CoordinationError(
        'EVIDENCE_STALE_BINDING',
        'evidence does not match current task revision, criteria, or subject',
        409,
      );
    }
    const upd = await client.query<ReviewEvidenceRow>(
      `UPDATE review_evidence SET consumed_at = $2 WHERE evidence_id = $1 RETURNING *`,
      [evidenceId, now.toISOString()],
    );
    return upd.rows[0]!;
  });
}

export async function recordTaskHistory(
  db: Pool | PoolClient,
  input: {
    readonly taskId: string;
    readonly attempt?: number;
    readonly stepSeq: number;
    readonly phase: string;
    readonly stateBefore: string;
    readonly stateAfter: string;
    readonly checkpointRef?: string | null;
    readonly reason?: string;
    readonly actorRef?: string;
    readonly eventKey: string;
  },
): Promise<void> {
  await db.query(
    `INSERT INTO task_history
       (task_id, attempt, step_seq, phase, state_before, state_after, checkpoint_ref, reason, actor_ref, event_key)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
     ON CONFLICT (event_key) DO NOTHING`,
    [
      input.taskId,
      input.attempt ?? 1,
      input.stepSeq,
      input.phase,
      input.stateBefore,
      input.stateAfter,
      input.checkpointRef ?? null,
      input.reason ?? '',
      input.actorRef ?? 'system',
      input.eventKey,
    ],
  );
}
