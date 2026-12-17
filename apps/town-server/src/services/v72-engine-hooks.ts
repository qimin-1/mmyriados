import crypto from 'node:crypto';
import { cfg } from '@ai-town/shared-types';
import type { Pool } from 'pg';
import type { TownWebSocketHub } from '../ws/town-hub.js';
import { emitWorkEvent } from '../ws/work-stream-emitter.js';
import { issueReviewEvidence } from './autonomy-evidence-service.js';
import { drainPendingInboxForTask } from './agent-inbox-service.js';
import { finishWorkSegment, releaseTaskSlots, reserveSlot, settleMaterialUsage, startWorkSegment, sweepExpiredLeases } from './runtime-leases-service.js';

/** Appends a D46 task_history step and D50 review_evidence record when tasks settle. */
/** Records V7.2 slot reservation, work segment start, and drains pending agent_inbox items. */
export async function recordTaskStartV72(
  pool: Pool,
  input: { readonly taskId: string; readonly agentId: string; readonly zoneId: string; readonly attempt?: number },
): Promise<void> {
  if (typeof pool?.query !== 'function') return;
  await reserveSlot(pool, { zoneId: input.zoneId, agentId: input.agentId, taskId: input.taskId }).catch(() => undefined);
  await startWorkSegment(pool, {
    taskId: input.taskId,
    attempt: input.attempt ?? 1,
    zoneId: input.zoneId,
    agentId: input.agentId,
  }).catch(() => undefined);
  await drainPendingInboxForTask(pool, input.agentId, input.taskId).catch(() => undefined);
}

export async function recordTaskSettlementV72(
  pool: Pool,
  input: {
    readonly taskId: string;
    readonly verdict: 'PASS' | 'FAIL';
    readonly reviewerId: string;
    readonly summary: string;
    readonly tokens?: number;
  },
): Promise<void> {
  if (typeof pool?.query !== 'function') return;
  const ttlSec = Math.max(60, cfg('task.evidence_ttl_sec'));
  const eventKey = `settle:${input.taskId}:${Date.now()}:${crypto.randomUUID().slice(0, 8)}`;
  await pool
    .query(
      `INSERT INTO task_history (task_id, attempt, step_seq, phase, state_before, state_after, reason, actor_ref, event_key)
       VALUES ($1::uuid, 1, 1, 'REVIEW', 'VERIFY_PENDING', $2, $3, $4, $5)
       ON CONFLICT (event_key) DO NOTHING`,
      [
        input.taskId,
        input.verdict === 'PASS' ? 'COMPLETED' : 'QUEUED',
        input.summary.slice(0, 300),
        input.reviewerId,
        eventKey,
      ],
    )
    .catch(() => undefined);
  await finishWorkSegment(pool, input.taskId, 1).catch(() => undefined);
  await releaseTaskSlots(pool, input.taskId).catch(() => undefined);
  await settleMaterialUsage(pool, { taskId: input.taskId, outcome: input.verdict === 'PASS' ? 'APPLIED_OK' : 'FAILED', scoreDelta: input.verdict === 'PASS' ? 0.1 : -0.1 }).catch(() => undefined);
  await issueReviewEvidence(pool, {
    taskId: input.taskId,
    attempt: 1,
    reviewerKind: 'AGENT',
    reviewerRef: input.reviewerId,
    reviewerId: input.reviewerId,
    taskRev: 1,
    criteria: { summary: input.summary.slice(0, 120) },
    subjectKind: 'TASK',
    subjectPayload: { taskId: input.taskId, tokens: input.tokens ?? 0 },
    outcome: { verdict: input.verdict, summary: input.summary.slice(0, 200) },
    ttlSeconds: ttlSec,
  }).catch(() => undefined);
}

/** Syncs live foundry zone builds to D54 foundry_builds + D53 zone_releases. */
export async function syncFoundryZoneOutcome(
  pool: Pool,
  hub: Pick<TownWebSocketHub, 'publishWork'> | undefined,
  input: {
    readonly taskId: string;
    readonly zoneId: string;
    readonly title: string;
    readonly success: boolean;
    /** Authoring rounds consumed; omitted when resuming straight from an approval. */
    readonly rounds?: number;
    /** Structured build report appended to the build row for the console timeline. */
    readonly report?: Record<string, unknown>;
  },
): Promise<void> {
  if (typeof pool?.query !== 'function') return;
  const timeoutSec = Math.min(cfg('workflow.job_timeout_sec'), cfg('foundry.build_timeout_sec'));
  const candidateLimit = Math.max(1, cfg('foundry.candidate_count'));
  const wishKey = `task:${input.taskId}:${input.zoneId}`;
  const status = input.success ? 'READY' : 'FAILED';
  const digest = crypto.createHash('sha256').update(`${wishKey}:${status}`).digest('hex');

  const buildRes = await pool
    .query<{ build_id: string }>(
      `INSERT INTO foundry_builds (wish_key, source_task_id, zone_id, status, recipe, deadline_at)
       VALUES ($1, $2::uuid, $3, $4, $5::jsonb, NOW() + ($6::int * INTERVAL '1 second'))
       ON CONFLICT (wish_key) DO UPDATE SET status = EXCLUDED.status, updated_at = NOW()
       RETURNING build_id`,
      [wishKey, input.taskId, input.zoneId, status, JSON.stringify({ timeoutSec, candidateLimit }), timeoutSec],
    )
    .catch(() => ({ rows: [] as Array<{ build_id: string }> }));
  const buildId = buildRes.rows[0]?.build_id ?? null;

  if (input.success) {
    const releaseRes = await pool
      .query<{ release_id: string }>(
        `INSERT INTO zone_releases (zone_id, semver, source, digest, state, manifest)
         VALUES ($1, '1.0.0', $2::jsonb, $3, 'ACTIVE', $4::jsonb)
         ON CONFLICT (zone_id, semver) DO NOTHING
         RETURNING release_id`,
        [
          input.zoneId,
          JSON.stringify({ buildId, taskId: input.taskId }),
          digest,
          JSON.stringify({ title: input.title, capability: `${input.zoneId}.default` }),
        ],
      )
      .catch(() => ({ rows: [] as Array<{ release_id: string }> }));
    let releaseId = releaseRes.rows[0]?.release_id ?? null;
    if (!releaseId) {
      const existing = await pool
        .query<{ release_id: string }>(
          `SELECT release_id FROM zone_releases WHERE zone_id = $1 AND semver = '1.0.0' LIMIT 1`,
          [input.zoneId],
        )
        .catch(() => ({ rows: [] as Array<{ release_id: string }> }));
      releaseId = existing.rows[0]?.release_id ?? null;
    }

    /*
     * Link the build to the release it produced.
     *
     * The build row used to be written with release_id NULL and round 0 and no
     * reports, while a separate ACTIVE release row appeared beside it. Capability
     * waiters resolve by `foundry_builds.release_id = <release>`, so an unattended
     * build could never satisfy one, and the console's build timeline had nothing
     * to show for a build that just ran several validation/smoke rounds.
     */
    if (buildId) {
      await pool
        .query(
          `UPDATE foundry_builds
              SET release_id = COALESCE($2::uuid, release_id),
                  round = GREATEST(round, COALESCE($3::int, 0)),
                  reports = CASE
                    WHEN $4::jsonb IS NULL THEN reports
                    ELSE reports || jsonb_build_array($4::jsonb)
                  END,
                  updated_at = NOW()
            WHERE build_id = $1::uuid`,
          [
            buildId,
            releaseId,
            input.rounds ?? null,
            input.report ? JSON.stringify(input.report) : null,
          ],
        )
        .catch(() => undefined);
    }
    if (releaseId) {
      await pool
        .query(`UPDATE zones SET active_release_id = $2::uuid WHERE zone_id = $1`, [
          input.zoneId,
          releaseId,
        ])
        .catch(() => undefined);
    }
  }
  emitWorkEvent(hub, 'BUILD_CHANGED', {
    resourceRef: `foundry:${input.zoneId}`,
    state: status,
    reason: input.title.slice(0, 120),
  });
}

/**
 * Copies the build's proxy-metered model spend onto the foundry task.
 *
 * The foundry author runs through the internal proxy with a task-scoped token, so
 * each model request is recorded in `model_requests` with that task id; the
 * direct foundry dispatch path never went through `executor-loop`'s per-hop
 * accounting, so its task row reported `tokens_consumed = 0` while spending
 * hundreds of thousands of tokens. Setting the absolute settled sum keeps the
 * number correct across retries and never double-counts.
 */
export async function recordFoundryTaskTokens(pool: Pool, taskId: string): Promise<number> {
  if (typeof pool?.query !== 'function') return 0;
  const res = await pool
    .query<{ tokens: string }>(
      `UPDATE tasks
          SET tokens_consumed = COALESCE((
            SELECT SUM(actual) FROM model_requests
             WHERE task_id = $1::uuid AND state = 'SETTLED'
          ), 0)
        WHERE task_id = $1::uuid
        RETURNING tokens_consumed::text AS tokens`,
      [taskId],
    )
    .catch(() => ({ rows: [] as Array<{ tokens: string }> }));
  return Number(res.rows[0]?.tokens ?? 0);
}

/** Records D74 backup_sets metadata whenever exportTownBackup finishes. */
export async function recordBackupExportV72(
  pool: Pool,
  hub: Pick<TownWebSocketHub, 'publishWork'> | undefined,
  archivePath: string,
  sizeBytes: number,
): Promise<void> {
  if (typeof pool?.query !== 'function') return;
  const digest = crypto.createHash('sha256').update(`${archivePath}:${sizeBytes}`).digest('hex');
  await pool
    .query(
      `INSERT INTO backup_sets (format_version, snapshot_seq, kind, digest, scope, verified_at, drill_status)
       VALUES ('v7.2', 0, 'FULL', $1, $2::jsonb, NOW(), 'EXPORTED')`,
      [digest, JSON.stringify({ archivePath, sizeBytes })],
    )
    .catch(() => undefined);
  emitWorkEvent(hub, 'BACKUP_PROGRESS', {
    resourceRef: `backup:${digest.slice(0, 12)}`,
    state: 'EXPORTED',
    progress: 100,
  });
}

/** Records D59 embedding_generations + D58 embedding_items on hot-switch / backfill. */
export async function recordEmbeddingItemV72(
  pool: Pool,
  input: {
    readonly collection: string;
    readonly modelId: string;
    readonly dimension: number;
    readonly objectRef: string;
  },
): Promise<void> {
  if (typeof pool?.query !== 'function') return;
  const minDim = cfg('embedding.min_dim');
  const maxDim = cfg('embedding.max_dim');
  if (input.dimension < minDim || input.dimension > maxDim) return;
  const indexName = `idx_${input.collection}_${input.modelId}_d${input.dimension}_v1`.replace(/[^a-zA-Z0-9_]/g, '_');
  const genRes = await pool
    .query<{ generation_id: string }>(
      `INSERT INTO embedding_generations (collection, model_id, model_rev, dimension, state, index_name)
       VALUES ($1, $2, 1, $3, 'ACTIVE', $4)
       ON CONFLICT (index_name) DO UPDATE SET state = 'ACTIVE'
       RETURNING generation_id`,
      [input.collection, input.modelId, input.dimension, indexName],
    )
    .catch(() => ({ rows: [] as Array<{ generation_id: string }> }));
  const genId = genRes.rows[0]?.generation_id;
  if (!genId) return;
  await pool
    .query(
      `INSERT INTO embedding_items (generation_id, object_ref, source_rev, status)
       VALUES ($1::uuid, $2, 1, 'INDEXED')
       ON CONFLICT (generation_id, object_ref) DO UPDATE SET source_rev = embedding_items.source_rev + 1`,
      [genId, input.objectRef],
    )
    .catch(() => undefined);
}

/** Periodic V7.2 maintenance tick: stalls, handoff expiry, device staleness, D84 metrics & D76 snapshots. */
export async function runV72RuntimeMaintenanceTick(
  pool: Pool,
  hub?: Pick<TownWebSocketHub, 'publishAlert' | 'publishWork'>,
): Promise<{ stalledTasks: number; expiredHandoffs: number; snapshotCreated: boolean }> {
  if (typeof pool?.query !== 'function') {
    return { stalledTasks: 0, expiredHandoffs: 0, snapshotCreated: false };
  }
  const stallLimit = Math.max(1, cfg('autonomy.stall_checks'));
  const resumeStartSec = Math.max(10, cfg('autonomy.resume_start_sec'));
  const handoffTtlSec = Math.max(30, cfg('handoff.offer_ttl_sec'));
  const edgeStaleSec = Math.max(30, cfg('edge.stale_sec'));
  const edgeOfflineSec = Math.max(edgeStaleSec + 1, cfg('edge.offline_sec'));
  const snapSec = Math.max(30, cfg('replay.snapshot_sec'));
  const snapEvents = Math.max(10, cfg('replay.snapshot_events'));
  const obsEnabled = cfg('observation.enabled');
  const obsTarget = cfg('observation.independent_target_ref');

  // 1. Flag stalled running tasks and raise PROGRESS_OVERDUE alert when crossing threshold
  const stalledRes = await pool
    .query<{ task_id: string; title: string; no_progress: number }>(
      `UPDATE tasks
          SET no_progress = no_progress + 1,
              last_checked_at = NOW()
        WHERE status = 'RUNNING'
          AND COALESCE(last_progress_at, started_at, created_at) < NOW() - ($1::int * INTERVAL '1 second')
        RETURNING task_id, title, no_progress`,
      [resumeStartSec],
    )
    .catch(() => ({ rows: [] as Array<{ task_id: string; title: string; no_progress: number }> }));
  for (const t of stalledRes.rows) {
    if (t.no_progress >= stallLimit) {
      hub?.publishAlert?.('PROGRESS_OVERDUE', {
        taskId: t.task_id,
        title: t.title,
        noProgress: t.no_progress,
      });
    }
  }

  await sweepExpiredLeases(pool).catch(() => undefined);

  // 2. Expire unaccepted screen_handoffs past offer_ttl_sec
  const handoffRes = await pool
    .query(
      `UPDATE screen_handoffs
          SET state = 'EXPIRED', closed_at = NOW()
        WHERE state = 'PENDING' AND expires_at < NOW() - ($1::int * INTERVAL '1 second')`,
      [Math.max(0, handoffTtlSec - 120)],
    )
    .catch(() => ({ rowCount: 0 }));

  // 3. Record edge perception staleness quality without erasing history
  await pool
    .query(
      `UPDATE perception_hot_states
          SET quality = CASE
            WHEN last_seen_at < NOW() - ($2::int * INTERVAL '1 second') THEN 'OFFLINE'
            WHEN last_seen_at < NOW() - ($1::int * INTERVAL '1 second') THEN 'STALE'
            ELSE 'FRESH'
          END,
          online_status = CASE
            WHEN last_seen_at < NOW() - ($2::int * INTERVAL '1 second') THEN 'OFFLINE'
            ELSE online_status
          END`,
      [edgeStaleSec, edgeOfflineSec],
    )
    .catch(() => undefined);

  // 4. Write D84 monitor_samples summary sample
  await pool
    .query(
      `INSERT INTO monitor_samples (source_ref, metric, bucket_at, period_sec, value, unit, labels, quality)
       VALUES ('town.runtime', 'stalled_tasks', NOW(), 60, $1, 'count', $2::jsonb, $3)`,
      [
        stalledRes.rows.length,
        JSON.stringify({ obsEnabled, obsConfigured: Boolean(obsTarget) }),
        obsEnabled && !obsTarget ? 'DEGRADED' : 'OK',
      ],
    )
    .catch(() => undefined);

  // 5. Periodic D76 world_snapshots checkpoint when either snapSec or snapEvents threshold hits
  let snapshotCreated = false;
  const evStats = await pool
    .query<{ max_seq: string; last_snap_seq: string; last_snap_at: string | null }>(
      `SELECT COALESCE((SELECT MAX(world_seq) FROM world_events), 0)::text AS max_seq,
              COALESCE((SELECT MAX(world_seq) FROM world_snapshots), 0)::text AS last_snap_seq,
              (SELECT MAX(captured_at)::text FROM world_snapshots) AS last_snap_at`,
    )
    .catch(() => ({ rows: [{ max_seq: '0', last_snap_seq: '0', last_snap_at: null }] }));
  const maxSeq = Number(evStats.rows[0]?.max_seq ?? 0);
  const lastSnapSeq = Number(evStats.rows[0]?.last_snap_seq ?? 0);
  const lastSnapAtMs = evStats.rows[0]?.last_snap_at ? Date.parse(evStats.rows[0].last_snap_at) : 0;
  const dueByEvents = maxSeq - lastSnapSeq >= snapEvents;
  const dueByTime = maxSeq > lastSnapSeq && (!lastSnapAtMs || Date.now() - lastSnapAtMs >= snapSec * 1000);
  if (dueByEvents || dueByTime) {
    const [zCnt, aCnt] = await Promise.all([
      pool.query<{ cnt: string }>(`SELECT COUNT(*)::text AS cnt FROM zones`).catch(() => ({ rows: [{ cnt: '0' }] })),
      pool.query<{ cnt: string }>(`SELECT COUNT(*)::text AS cnt FROM agents WHERE archived_at IS NULL`).catch(() => ({ rows: [{ cnt: '0' }] })),
    ]);
    const snapIns = await pool
      .query(
        `INSERT INTO world_snapshots (stream_epoch, world_seq, scene_version, payload_ref, snapshot_json, checksum)
         VALUES (1, $1, 1, $2, $3::jsonb, $4)
         ON CONFLICT (stream_epoch, world_seq) DO NOTHING`,
        [
          maxSeq,
          `world://epoch-1/seq-${maxSeq}`,
          JSON.stringify({ zonesCount: Number(zCnt.rows[0]?.cnt ?? 0), agentsCount: Number(aCnt.rows[0]?.cnt ?? 0) }),
          crypto.createHash('sha256').update(`snap:${maxSeq}`).digest('hex'),
        ],
      )
      .catch(() => ({ rowCount: 0 }));
    snapshotCreated = (snapIns.rowCount ?? 0) > 0;
  }

  return {
    stalledTasks: stalledRes.rows.length,
    expiredHandoffs: handoffRes.rowCount ?? 0,
    snapshotCreated,
  };
}
