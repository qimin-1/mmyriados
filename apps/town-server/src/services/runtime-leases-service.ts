/**
 * V7.2 live runtime coordination tables:
 * - D62 `slot_reservations`
 * - D63 `resource_holds`
 * - D57 `work_segments`
 * - D60 `zone_instances`
 * - D81 `material_usage`
 * - D71 `dossier_event_links`
 */
import type { Pool } from 'pg';

export async function reserveSlot(
  pool: Pool,
  input: {
    readonly zoneId: string;
    readonly agentId: string;
    readonly taskId: string;
    readonly plane?: string;
    readonly ttlSec?: number;
  },
): Promise<{ reservationId: string } | null> {
  if (typeof pool?.query !== 'function') return null;
  const ttl = Math.max(30, input.ttlSec ?? 300);
  const res = await pool.query<{ reservation_id: string }>(
    `INSERT INTO slot_reservations (zone_id, agent_id, task_id, plane, position, expires_at, state)
     VALUES ($1, $2, $3::uuid, $4, 0, NOW() + ($5::int * INTERVAL '1 second'), 'ACTIVE')
     RETURNING reservation_id`,
    [input.zoneId, input.agentId, input.taskId, input.plane ?? 'ACTION', ttl],
  );
  return res.rows[0] ? { reservationId: res.rows[0].reservation_id } : null;
}

export async function releaseTaskSlots(pool: Pool, taskId: string): Promise<number> {
  if (typeof pool?.query !== 'function') return 0;
  const res = await pool.query(
    `UPDATE slot_reservations SET state = 'RELEASED' WHERE task_id = $1::uuid AND state = 'ACTIVE'`,
    [taskId],
  );
  return res.rowCount ?? 0;
}

export async function acquireResourceHold(
  pool: Pool,
  input: {
    readonly ownerRef: string;
    readonly resourceKey: string;
    readonly quantity?: number;
    readonly unit?: string;
    readonly ttlSec?: number;
  },
): Promise<{ holdId: string } | null> {
  if (typeof pool?.query !== 'function') return null;
  const ttl = Math.max(30, input.ttlSec ?? 300);
  const res = await pool.query<{ hold_id: string }>(
    `INSERT INTO resource_holds (owner_ref, resource_key, quantity, unit, state, expires_at)
     VALUES ($1, $2, $3, $4, 'HELD', NOW() + ($5::int * INTERVAL '1 second'))
     RETURNING hold_id`,
    [input.ownerRef, input.resourceKey, Math.max(1, input.quantity ?? 1), input.unit ?? 'slot', ttl],
  );
  return res.rows[0] ? { holdId: res.rows[0].hold_id } : null;
}

export async function releaseResourceHolds(pool: Pool, ownerRef: string): Promise<number> {
  if (typeof pool?.query !== 'function') return 0;
  const res = await pool.query(
    `UPDATE resource_holds SET state = 'RELEASED', released_at = NOW() WHERE owner_ref = $1 AND state = 'HELD'`,
    [ownerRef],
  );
  return res.rowCount ?? 0;
}

export async function sweepExpiredLeases(pool: Pool): Promise<{ slotsExpired: number; holdsExpired: number }> {
  if (typeof pool?.query !== 'function') return { slotsExpired: 0, holdsExpired: 0 };
  const s = await pool
    .query(`UPDATE slot_reservations SET state = 'EXPIRED' WHERE state = 'ACTIVE' AND expires_at < NOW()`)
    .catch(() => ({ rowCount: 0 }));
  const h = await pool
    .query(`UPDATE resource_holds SET state = 'EXPIRED', released_at = NOW() WHERE state = 'HELD' AND expires_at < NOW()`)
    .catch(() => ({ rowCount: 0 }));
  return { slotsExpired: s.rowCount ?? 0, holdsExpired: h.rowCount ?? 0 };
}

export async function startWorkSegment(
  pool: Pool,
  input: {
    readonly taskId: string;
    readonly attempt?: number;
    readonly zoneId: string;
    readonly agentId: string;
    readonly releaseId?: string | null;
    readonly toolsHash?: string;
    readonly inputs?: Record<string, unknown>;
  },
): Promise<string | null> {
  if (typeof pool?.query !== 'function') return null;
  const attempt = Math.max(1, input.attempt ?? 1);
  const ordRes = await pool.query<{ next_ord: number }>(
    `SELECT COALESCE(MAX(ordinal), 0)::int + 1 AS next_ord FROM work_segments WHERE task_id = $1::uuid AND attempt = $2`,
    [input.taskId, attempt],
  );
  const ordinal = Number(ordRes.rows[0]?.next_ord ?? 1);
  const res = await pool.query<{ segment_id: string }>(
    `INSERT INTO work_segments (task_id, attempt, ordinal, zone_id, agent_id, release_id, tools_hash, inputs)
     VALUES ($1::uuid, $2, $3, $4, $5, $6::uuid, $7, $8::jsonb)
     RETURNING segment_id`,
    [
      input.taskId,
      attempt,
      ordinal,
      input.zoneId,
      input.agentId,
      input.releaseId ?? null,
      input.toolsHash ?? '',
      JSON.stringify(input.inputs ?? {}),
    ],
  );
  return res.rows[0]?.segment_id ?? null;
}

export async function finishWorkSegment(pool: Pool, taskId: string, attempt = 1): Promise<number> {
  if (typeof pool?.query !== 'function') return 0;
  const res = await pool.query(
    `UPDATE work_segments SET ended_at = NOW() WHERE task_id = $1::uuid AND attempt = $2 AND ended_at IS NULL`,
    [taskId, Math.max(1, attempt)],
  );
  return res.rowCount ?? 0;
}

export async function upsertZoneInstance(
  pool: Pool,
  input: {
    readonly zoneId: string;
    readonly hostRef?: string;
    readonly status: 'STARTING' | 'READY' | 'STOPPED' | 'ERROR';
    readonly baseUrl?: string;
    readonly resourceLimits?: Record<string, unknown>;
  },
): Promise<void> {
  if (typeof pool?.query !== 'function') return;
  const relRes = await pool
    .query<{ release_id: string }>(
      `SELECT release_id FROM zone_releases WHERE zone_id = $1 ORDER BY created_at DESC LIMIT 1`,
      [input.zoneId],
    )
    .catch(() => ({ rows: [] as Array<{ release_id: string }> }));
  const releaseId = relRes.rows[0]?.release_id;
  if (!releaseId) return;

  await pool
    .query(
      `INSERT INTO zone_instances (release_id, host_ref, generation, status, resource_limits, health, last_active)
       VALUES ($1::uuid, $2, 1, $3, $4::jsonb, $5::jsonb, NOW())
       ON CONFLICT (release_id, host_ref, generation)
       DO UPDATE SET status = EXCLUDED.status, health = EXCLUDED.health, last_active = NOW(),
                     stopped_at = CASE WHEN EXCLUDED.status = 'STOPPED' THEN NOW() ELSE NULL END`,
      [
        releaseId,
        input.hostRef ?? 'localhost',
        input.status,
        JSON.stringify(input.resourceLimits ?? {}),
        JSON.stringify({ baseUrl: input.baseUrl ?? null }),
      ],
    )
    .catch(() => undefined);
}

export async function recordMaterialUsage(
  pool: Pool,
  input: {
    readonly taskId: string;
    readonly attempt?: number;
    readonly materialRef: string;
    readonly materialRev?: number;
    readonly injected?: boolean;
    readonly applied?: boolean;
  },
): Promise<void> {
  if (typeof pool?.query !== 'function') return;
  await pool
    .query(
      `INSERT INTO material_usage (task_id, attempt, material_ref, material_rev, injected, applied)
       VALUES ($1::uuid, $2, $3, $4, $5, $6)
       ON CONFLICT (task_id, attempt, material_ref, material_rev)
       DO UPDATE SET injected = material_usage.injected OR EXCLUDED.injected,
                     applied = material_usage.applied OR EXCLUDED.applied`,
      [
        input.taskId,
        Math.max(1, input.attempt ?? 1),
        input.materialRef,
        Math.max(1, input.materialRev ?? 1),
        Boolean(input.injected ?? true),
        Boolean(input.applied ?? false),
      ],
    )
    .catch(() => undefined);
}

export async function settleMaterialUsage(
  pool: Pool,
  input: { readonly taskId: string; readonly attempt?: number; readonly outcome: 'APPLIED_OK' | 'FAILED' | 'REOPENED'; readonly scoreDelta: number },
): Promise<void> {
  if (typeof pool?.query !== 'function') return;
  await pool
    .query(
      `UPDATE material_usage
          SET outcome = $3,
              score_delta = $4,
              settled_at = COALESCE(settled_at, NOW())
        WHERE task_id = $1::uuid AND attempt = $2 AND settled_at IS NULL`,
      [input.taskId, Math.max(1, input.attempt ?? 1), input.outcome, input.scoreDelta],
    )
    .catch(() => undefined);
}

export async function linkDossierEvent(
  pool: Pool,
  input: { readonly dossierId: string; readonly eventId: number | string; readonly relation?: string },
): Promise<void> {
  if (typeof pool?.query !== 'function') return;
  await pool
    .query(
      `INSERT INTO dossier_event_links (dossier_id, event_id, relation)
       VALUES ($1::uuid, $2::bigint, $3)
       ON CONFLICT (dossier_id, event_id, relation) DO NOTHING`,
      [input.dossierId, String(input.eventId), input.relation ?? 'PRIMARY'],
    )
    .catch(() => undefined);
}
