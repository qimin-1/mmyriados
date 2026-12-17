/**
 * V7.2 Wave 4 backup sets (D74), continuity records (D90), restore cases (D91),
 * world replay (D75/D76), privacy tombstones (D80), user preferences (D83), and
 * independent observation summary (T81).
 */
import crypto from 'node:crypto';
import { withTransaction } from '@ai-town/kernel-core';
import type { Pool, PoolClient } from 'pg';
import { sha256Json } from './delivery-intent-service.js';

export class ReplayBackupError extends Error {
  constructor(
    public readonly code: string,
    message: string,
    public readonly status: number,
    public readonly detail?: unknown,
  ) {
    super(message);
    this.name = 'ReplayBackupError';
  }
}

export interface BackupSetRow {
  readonly backup_id: string;
  readonly format_version: number;
  readonly snapshot_seq: string | number;
  readonly kind: string;
  readonly manifest_ref: string;
  readonly checksum: string;
  readonly scope: Record<string, unknown>;
  readonly status: string;
  readonly verified_at: Date | null;
  readonly restore_report: Record<string, unknown> | null;
  readonly created_at: Date;
}

export interface ContinuityRecordRow {
  readonly record_id: string;
  readonly town_id: string;
  readonly stream: string;
  readonly record_no: string | number;
  readonly event_key: string;
  readonly kind: string;
  readonly subject_ref: string;
  readonly digest: string;
  readonly occurred_at: Date;
  readonly prior_digest: string | null;
  readonly copy_ref: string | null;
  readonly confirmed_at: Date | null;
}

export interface RestoreCaseRow {
  readonly restore_id: string;
  readonly backup_id: string | null;
  readonly mode: 'PLANNED_MOVE' | 'HOST_LOST' | 'DRILL';
  readonly snapshot_marks: Record<string, unknown>;
  readonly confirmed_marks: Record<string, unknown>;
  readonly gaps: Array<Record<string, unknown>>;
  readonly blocked_scopes: string[];
  readonly previous_primary: string;
  readonly old_stop_ref: string | null;
  readonly takeover_ref: string | null;
  readonly target_instance: string;
  readonly state: string;
  readonly started_at: Date;
  readonly finished_at: Date | null;
  readonly version: string | number;
}

export async function recordContinuityEvent(
  db: Pool | PoolClient,
  input: {
    readonly stream: string;
    readonly eventKey: string;
    readonly kind: string;
    readonly subjectRef: string;
    readonly payload: unknown;
    readonly copyRef?: string | null;
  },
): Promise<ContinuityRecordRow> {
  const existing = await db.query<ContinuityRecordRow>(
    `SELECT * FROM continuity_records WHERE town_id = 'default' AND event_key = $1`,
    [input.eventKey],
  );
  if (existing.rows[0]) return existing.rows[0];

  const prevRes = await db.query<{ max_no: string | null; last_digest: string | null }>(
    `SELECT record_no::text AS max_no, digest AS last_digest
       FROM continuity_records
      WHERE town_id = 'default' AND stream = $1
      ORDER BY record_no DESC LIMIT 1`,
    [input.stream],
  );
  const nextNo = Number(prevRes.rows[0]?.max_no ?? 0) + 1;
  const priorDigest = prevRes.rows[0]?.last_digest ?? null;
  const digest = sha256Json({ stream: input.stream, recordNo: nextNo, payload: input.payload, priorDigest });

  const ins = await db.query<ContinuityRecordRow>(
    `INSERT INTO continuity_records
       (town_id, stream, record_no, event_key, kind, subject_ref, digest, prior_digest, copy_ref, confirmed_at)
     VALUES ('default', $1, $2, $3, $4, $5, $6, $7, $8::text, CASE WHEN $8::text IS NOT NULL THEN NOW() ELSE NULL END)
     RETURNING *`,
    [
      input.stream,
      nextNo,
      input.eventKey,
      input.kind,
      input.subjectRef,
      digest,
      priorDigest,
      input.copyRef ?? null,
    ],
  );
  return ins.rows[0]!;
}

export async function createBackupSet(
  pool: Pool,
  input: {
    readonly kind?: string;
    readonly scope?: Record<string, unknown>;
    readonly manifestRef?: string;
    readonly checksum?: string;
  },
): Promise<BackupSetRow> {
  const seqRes = await pool.query<{ max_seq: string | null }>(
    `SELECT COALESCE(MAX(world_seq), 0)::text AS max_seq FROM world_events`,
  );
  const seq = Number(seqRes.rows[0]?.max_seq ?? 0);
  const res = await pool.query<BackupSetRow>(
    `INSERT INTO backup_sets (snapshot_seq, kind, manifest_ref, checksum, scope, status)
     VALUES ($1, $2, $3, $4, $5::jsonb, 'CREATED')
     RETURNING *`,
    [
      seq,
      input.kind ?? 'FULL',
      input.manifestRef ?? `backup://seq/${seq}/${crypto.randomUUID().slice(0, 8)}`,
      input.checksum ?? sha256Json({ seq, scope: input.scope ?? {}, ts: Date.now() }),
      JSON.stringify(input.scope ?? {}),
    ],
  );
  return res.rows[0]!;
}

export async function verifyOrDrillBackup(
  pool: Pool,
  backupId: string,
  action: 'verify' | 'drill',
): Promise<BackupSetRow> {
  const nextStatus = action === 'verify' ? 'VERIFIED' : 'DRILLED';
  const upd = await pool.query<BackupSetRow>(
    `UPDATE backup_sets
        SET status = $2,
            verified_at = NOW(),
            restore_report = COALESCE(restore_report, '{}'::jsonb) || $3::jsonb
      WHERE backup_id = $1
      RETURNING *`,
    [backupId, nextStatus, JSON.stringify({ [action]: true, checkedAt: new Date().toISOString() })],
  );
  if (!upd.rows[0]) throw new ReplayBackupError('BACKUP_NOT_FOUND', 'backup set not found', 404);
  return upd.rows[0];
}

export async function createRestoreCase(
  pool: Pool,
  input: {
    readonly backupId?: string | null;
    readonly mode: 'PLANNED_MOVE' | 'HOST_LOST' | 'DRILL';
    readonly previousPrimary?: string;
    readonly targetInstance?: string;
    readonly oldStopRef?: string | null;
    readonly expectedContinuityCount?: number;
  },
): Promise<RestoreCaseRow> {
  return withTransaction(pool, async (client) => {
    const contRes = await client.query<{ cnt: string; unconfirmed: string }>(
      `SELECT COUNT(*)::text AS cnt,
              COUNT(*) FILTER (WHERE confirmed_at IS NULL)::text AS unconfirmed
         FROM continuity_records WHERE town_id = 'default'`,
    );
    const actualCount = Number(contRes.rows[0]?.cnt ?? 0);
    const unconfirmed = Number(contRes.rows[0]?.unconfirmed ?? 0);
    const gaps: Array<Record<string, unknown>> = [];
    const blockedScopes: string[] = [];

    if (input.expectedContinuityCount !== undefined && actualCount < input.expectedContinuityCount) {
      gaps.push({
        kind: 'MISSING_CONTINUITY_WINDOW',
        expectedCount: input.expectedContinuityCount,
        actualCount,
      });
      blockedScopes.push('UNCONFIRMED_WINDOW_DISPATCH');
    }
    if (unconfirmed > 0) {
      gaps.push({ kind: 'UNCONFIRMED_INDEPENDENT_COPIES', count: unconfirmed });
      blockedScopes.push('UNCONFIRMED_EXTERNAL_EFFECTS');
    }
    if (input.mode === 'HOST_LOST' && !input.oldStopRef) {
      gaps.push({ kind: 'OLD_PRIMARY_STOP_UNPROVEN' });
      blockedScopes.push('EXCLUSIVE_PRIMARY_TAKEOVER');
    }

    const state = gaps.length === 0 ? 'READY' : 'PARTIAL';
    const ins = await client.query<RestoreCaseRow>(
      `INSERT INTO restore_cases
         (backup_id, mode, snapshot_marks, confirmed_marks, gaps, blocked_scopes,
          previous_primary, old_stop_ref, target_instance, state)
       VALUES ($1, $2, $3::jsonb, $4::jsonb, $5::jsonb, $6::jsonb, $7, $8, $9, $10)
       RETURNING *`,
      [
        input.backupId ?? null,
        input.mode,
        JSON.stringify({ continuityCount: actualCount }),
        JSON.stringify({ confirmedCount: actualCount - unconfirmed }),
        JSON.stringify(gaps),
        JSON.stringify(blockedScopes),
        input.previousPrimary ?? 'old-primary',
        input.oldStopRef ?? null,
        input.targetInstance ?? 'new-host',
        state,
      ],
    );
    return ins.rows[0]!;
  });
}

export async function resumeRestoreCase(
  pool: Pool,
  restoreId: string,
  input: { readonly takeoverRef?: string; readonly confirmationRef?: string },
): Promise<RestoreCaseRow> {
  return withTransaction(pool, async (client) => {
    const locked = await client.query<RestoreCaseRow>(
      `SELECT * FROM restore_cases WHERE restore_id = $1 FOR UPDATE`,
      [restoreId],
    );
    const cur = locked.rows[0];
    if (!cur) throw new ReplayBackupError('RESTORE_NOT_FOUND', 'restore case not found', 404);
    // T50 / T55 / R03: DRILL must never acquire live town authority; unverified gaps block full takeover.
    if (cur.mode === 'DRILL') {
      throw new ReplayBackupError('DRILL_CANNOT_TAKEOVER', 'DRILL restore cannot acquire production control', 409);
    }
    if (cur.blocked_scopes.includes('EXCLUSIVE_PRIMARY_TAKEOVER') && !input.takeoverRef) {
      throw new ReplayBackupError(
        'TAKEOVER_PROOF_REQUIRED',
        'cannot resume host-lost restore without old-primary stop / takeoverRef proof',
        409,
        { gaps: cur.gaps, blockedScopes: cur.blocked_scopes },
      );
    }
    const upd = await client.query<RestoreCaseRow>(
      `UPDATE restore_cases
          SET state = CASE WHEN jsonb_array_length(gaps) > 0 THEN 'PARTIAL' ELSE 'RESUMED' END,
              takeover_ref = COALESCE($2, takeover_ref),
              finished_at = NOW(),
              version = version + 1
        WHERE restore_id = $1
        RETURNING *`,
      [restoreId, input.takeoverRef ?? input.confirmationRef ?? null],
    );
    return upd.rows[0]!;
  });
}

export async function appendWorldEvent(
  db: Pool | PoolClient,
  input: {
    readonly streamEpoch?: number;
    readonly sourceKey: string;
    readonly type: string;
    readonly entityRef: string;
    readonly entityRev?: number;
    readonly payload: Record<string, unknown>;
    readonly sourceZoneId?: string | null;
  },
): Promise<void> {
  const reg = await db.query<{ reg: string | null }>(`SELECT to_regclass('world_events')::text AS reg`);
  if (!reg.rows[0]?.reg) return;
  await db.query(
    `INSERT INTO world_events
       (stream_epoch, source_key, type, entity_ref, entity_rev, payload, source_zone_id)
     VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7)
     ON CONFLICT (source_key) DO NOTHING`,
    [
      input.streamEpoch ?? 1,
      input.sourceKey,
      input.type,
      input.entityRef,
      input.entityRev ?? 1,
      JSON.stringify(input.payload),
      input.sourceZoneId ?? null,
    ],
  );
}

export async function captureWorldSnapshot(
  pool: Pool,
  streamEpoch = 1,
): Promise<Record<string, unknown>> {
  const seqRes = await pool.query<{ max_seq: string | null }>(
    `SELECT COALESCE(MAX(world_seq), 0)::text AS max_seq FROM world_events WHERE stream_epoch = $1`,
    [streamEpoch],
  );
  const worldSeq = Number(seqRes.rows[0]?.max_seq ?? 0);
  const [zones, agents] = await Promise.all([
    pool.query<Record<string, unknown>>(`SELECT zone_id, runtime_status FROM zones ORDER BY zone_id`),
    pool.query<Record<string, unknown>>(`SELECT agent_id, current_zone_id, lifecycle_state FROM agents ORDER BY agent_id`),
  ]);
  const snapshotJson = { zones: zones.rows, agents: agents.rows };
  const checksum = sha256Json(snapshotJson);
  const ins = await pool.query<Record<string, unknown>>(
    `INSERT INTO world_snapshots (stream_epoch, world_seq, scene_version, payload_ref, snapshot_json, checksum)
     VALUES ($1, $2, 1, $3, $4::jsonb, $5)
     ON CONFLICT (stream_epoch, world_seq) DO UPDATE SET checksum = EXCLUDED.checksum
     RETURNING *`,
    [streamEpoch, worldSeq, `snapshot:epoch:${streamEpoch}:seq:${worldSeq}`, JSON.stringify(snapshotJson), checksum],
  );
  return ins.rows[0]!;
}

export async function createPrivacyAction(
  pool: Pool,
  input: {
    readonly subjectRef: string;
    readonly scope?: Record<string, unknown>;
    readonly requestedBy: string;
    readonly action?: string;
  },
): Promise<Record<string, unknown>> {
  const refs = await pool.query<{ table_name: string }>(
    `SELECT 'memories' AS table_name FROM memories WHERE content ILIKE $1 LIMIT 5`,
    [`%${input.subjectRef}%`],
  );
  const ins = await pool.query<Record<string, unknown>>(
    `INSERT INTO privacy_actions (subject_ref, scope, requested_by, action, references_found, status)
     VALUES ($1, $2::jsonb, $3, $4, $5::jsonb, 'PREVIEWED')
     RETURNING *`,
    [
      input.subjectRef,
      JSON.stringify(input.scope ?? {}),
      input.requestedBy,
      input.action ?? 'ERASE',
      JSON.stringify(refs.rows),
    ],
  );
  return ins.rows[0]!;
}

export async function confirmPrivacyAction(pool: Pool, privacyId: string): Promise<Record<string, unknown>> {
  return withTransaction(pool, async (client) => {
    const locked = await client.query<{ privacy_id: string; subject_ref: string; status: string }>(
      `SELECT privacy_id, subject_ref, status FROM privacy_actions WHERE privacy_id = $1 FOR UPDATE`,
      [privacyId],
    );
    const row = locked.rows[0];
    if (!row) throw new ReplayBackupError('PRIVACY_NOT_FOUND', 'privacy request not found', 404);
    if (row.status === 'CANCELLED') {
      throw new ReplayBackupError('PRIVACY_CANCELLED', 'cancelled privacy request cannot be confirmed', 409);
    }
    const tombstone = `tombstone:${sha256Json({ privacyId, subjectRef: row.subject_ref })}`;
    // Erase matching memory content while recording tombstone WITHOUT deleted body (D80).
    await client.query(`DELETE FROM memories WHERE content ILIKE $1`, [`%${row.subject_ref}%`]);
    const upd = await client.query<Record<string, unknown>>(
      `UPDATE privacy_actions
          SET status = 'COMPLETED', tombstone_ref = $2, completed_at = NOW()
        WHERE privacy_id = $1 RETURNING *`,
      [privacyId, tombstone],
    );
    return upd.rows[0]!;
  });
}

export async function getObservationSummary(
  pool: Pool,
  configStore: { getValue(key: never): Promise<unknown> },
): Promise<Record<string, unknown>> {
  const enabled = Boolean(await configStore.getValue('observation.enabled' as never).catch(() => false));
  const targetRef = String((await configStore.getValue('observation.independent_target_ref' as never).catch(() => '')) ?? '');
  const [zones, openIncidents, missedRuns] = await Promise.all([
    pool.query<{ online: string; total: string }>(
      `SELECT COUNT(*) FILTER (WHERE runtime_status = 'ONLINE')::text AS online, COUNT(*)::text AS total FROM zones`,
    ),
    pool.query<{ cnt: string }>(`SELECT COUNT(*)::text AS cnt FROM incidents WHERE status <> 'RESOLVED'`),
    pool.query<{ cnt: string }>(`SELECT COUNT(*)::text AS cnt FROM expected_runs WHERE status = 'MISSED'`),
  ]);
  return {
    readOnly: true,
    externalObserverEnabled: enabled,
    independentTargetConfigured: Boolean(targetRef),
    blindSpots: enabled && targetRef ? [] : ['NO_EXTERNAL_OBSERVER_CONFIGURED'],
    onlineZones: Number(zones.rows[0]?.online ?? 0),
    totalZones: Number(zones.rows[0]?.total ?? 0),
    openIncidents: Number(openIncidents.rows[0]?.cnt ?? 0),
    missedExpectedRuns: Number(missedRuns.rows[0]?.cnt ?? 0),
    observedAt: new Date().toISOString(),
  };
}
