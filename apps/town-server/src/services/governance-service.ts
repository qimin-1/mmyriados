import { validateConfigPatch, type ConfigFieldError } from '@ai-town/shared-types';
/**
 * Governance service (V7.2 §02 / D36, D37, D38):
 *   * D36 revision_history — redacted config snapshots, diff preview, and version-safe restore
 *   * D37 town_control — persistent stop state, epoch, timezone cutover, resume preview
 *   * D38 policy_grants — scoped explicit permissions with preview & revoke
 */
import type { SystemConfigStore } from '@ai-town/kernel-core';
import { withTransaction } from '@ai-town/kernel-core';
import type { Pool, PoolClient } from 'pg';
import { readEmergencyStop } from './emergency-stop.js';

export class GovernanceError extends Error {
  constructor(
    public readonly code: string,
    message: string,
    public readonly status: number,
    public readonly detail?: unknown,
  ) {
    super(message);
    this.name = 'GovernanceError';
  }
}

export interface RevisionHistoryRow {
  readonly revision_id: string;
  readonly object_ref: string;
  readonly rev: string | number;
  readonly global_rev: string | number | null;
  readonly previous_id: string | null;
  readonly diff: Record<string, unknown>;
  readonly snapshot: Record<string, unknown>;
  readonly actor_ref: string;
  readonly reason: string;
  readonly effective_at: Date;
}

export interface TownControlRow {
  readonly town_id: string;
  readonly global_rev: string | number;
  readonly epoch: string | number;
  readonly primary_instance: string;
  readonly lock_until: Date;
  readonly stop_state: 'RUNNING' | 'STOPPED' | 'READ_ONLY';
  readonly stopped_by: string | null;
  readonly reason: string | null;
  readonly stop_at: Date | null;
  readonly owner_timezone: string;
  readonly next_cutover: Date | null;
  readonly pending_timezone: string | null;
  readonly pending_tz_rev: string | number | null;
  readonly applied_tz_rev: string | number;
  readonly transfer_ref: string | null;
  readonly updated_at: Date;
}

export interface PolicyGrantRow {
  readonly grant_id: string;
  readonly principal: string;
  readonly resource: string;
  readonly actions: string[];
  readonly limits: Record<string, unknown>;
  readonly starts_at: Date;
  readonly expires_at: Date | null;
  readonly approved_by: string;
  readonly status: 'PENDING' | 'ACTIVE' | 'REVOKED' | 'EXPIRED';
  readonly revoked_at: Date | null;
  readonly version: string | number;
  readonly created_at: Date;
}

const SENSITIVE_KEY_RE = /(secret|token|password|key|passphrase|auth|credential)/i;

export function redactConfigSnapshot(values: Readonly<Record<string, unknown>>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(values)) {
    out[k] = SENSITIVE_KEY_RE.test(k) ? '[REDACTED]' : v;
  }
  return out;
}

export async function recordRevisionHistory(
  db: Pool | PoolClient,
  input: {
    readonly objectRef: string;
    readonly rev: number;
    readonly diff: Record<string, unknown>;
    readonly snapshot: Record<string, unknown>;
    readonly actorRef: string;
    readonly reason: string;
  },
): Promise<RevisionHistoryRow | null> {
  const reg = await db.query<{ reg: string | null }>(`SELECT to_regclass('revision_history')::text AS reg`);
  if (!reg.rows[0]?.reg) return null;

  const prevRes = await db.query<{ revision_id: string }>(
    `SELECT revision_id FROM revision_history WHERE object_ref = $1 ORDER BY rev DESC LIMIT 1`,
    [input.objectRef],
  );
  const res = await db.query<RevisionHistoryRow>(
    `INSERT INTO revision_history
       (object_ref, rev, global_rev, previous_id, diff, snapshot, actor_ref, reason)
     VALUES ($1, $2, $2, $3, $4::jsonb, $5::jsonb, $6, $7)
     ON CONFLICT (object_ref, rev) DO UPDATE
       SET diff = EXCLUDED.diff,
           snapshot = EXCLUDED.snapshot,
           actor_ref = EXCLUDED.actor_ref,
           reason = EXCLUDED.reason,
           effective_at = NOW()
     RETURNING *`,
    [
      input.objectRef,
      input.rev,
      prevRes.rows[0]?.revision_id ?? null,
      JSON.stringify(redactConfigSnapshot(input.diff)),
      JSON.stringify(redactConfigSnapshot(input.snapshot)),
      input.actorRef,
      input.reason,
    ],
  );
  return res.rows[0] ?? null;
}

export async function listConfigHistory(pool: Pool, limit = 50): Promise<RevisionHistoryRow[]> {
  const res = await pool.query<RevisionHistoryRow>(
    `SELECT * FROM revision_history
      WHERE object_ref = 'system.config'
      ORDER BY rev DESC
      LIMIT $1`,
    [Math.min(100, Math.max(1, limit))],
  );
  return res.rows;
}

export async function previewConfigPatch(
  configStore: SystemConfigStore,
  updates: Record<string, unknown>,
  expectedVersion?: number,
): Promise<{
  currentVersion: number;
  versionConflict: boolean;
  valid: boolean;
  fieldErrors: ConfigFieldError[];
  changes: Array<{ key: string; before: unknown; after: unknown }>;
  timezoneCutoverNote: string | null;
}> {
  const snap = await configStore.getSnapshot();
  const changes: Array<{ key: string; before: unknown; after: unknown }> = [];
  for (const [k, after] of Object.entries(updates)) {
    const before = snap.values[k];
    if (JSON.stringify(before) !== JSON.stringify(after)) {
      changes.push({
        key: k,
        before: SENSITIVE_KEY_RE.test(k) ? '[REDACTED]' : before,
        after: SENSITIVE_KEY_RE.test(k) ? '[REDACTED]' : after,
      });
    }
  }
  const validation = validateConfigPatch(snap.values, updates, 'OWNER_LOCAL');
  const tzChanged = changes.some((c) => c.key === 'global.owner_timezone');
  return {
    valid: validation.valid,
    fieldErrors: validation.fieldErrors,
    currentVersion: snap.version,
    versionConflict: expectedVersion !== undefined && expectedVersion !== snap.version,
    changes,
    timezoneCutoverNote: tzChanged
      ? '时区变更仅影响未开始的下一周期与未来账日，已结算账期保持原日期不变'
      : null,
  };
}

export async function restoreConfigRevision(
  pool: Pool,
  configStore: SystemConfigStore,
  input: {
    readonly targetRev: number;
    readonly actorRef: string;
    readonly expectedVersion?: number;
  },
): Promise<{ version: number; restoredFromRev: number; keysApplied: number }> {
  const snap = await configStore.getSnapshot();
  if (input.expectedVersion !== undefined && input.expectedVersion !== snap.version) {
    throw new GovernanceError('VERSION_CONFLICT', 'config version mismatch before restore', 409, {
      currentVersion: snap.version,
    });
  }
  const revRes = await pool.query<RevisionHistoryRow>(
    `SELECT * FROM revision_history WHERE object_ref = 'system.config' AND rev = $1`,
    [input.targetRev],
  );
  const rev = revRes.rows[0];
  if (!rev) {
    throw new GovernanceError('REVISION_NOT_FOUND', `config revision ${input.targetRev} not found`, 404);
  }
  const safeUpdates: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(rev.snapshot)) {
    if (!SENSITIVE_KEY_RE.test(k) && v !== '[REDACTED]') {
      safeUpdates[k] = v;
    }
  }
  const next = await configStore.patchConfigBatch(safeUpdates, input.actorRef);
  await recordRevisionHistory(pool, {
    objectRef: 'system.config',
    rev: next.version,
    diff: safeUpdates,
    snapshot: next.values,
    actorRef: input.actorRef,
    reason: `restore_from_rev:${input.targetRev}`,
  });
  return {
    version: next.version,
    restoredFromRev: input.targetRev,
    keysApplied: Object.keys(safeUpdates).length,
  };
}

export async function getTownControlState(
  pool: Pool,
  configStore: SystemConfigStore,
): Promise<{
  control: TownControlRow;
  emergencyStop: { stopped: boolean; epoch: number; by: string | null; at: string | null };
  configVersion: number;
}> {
  const [ctrlRes, emergencyStop, snap] = await Promise.all([
    pool.query<TownControlRow>(`SELECT * FROM town_control WHERE town_id = 'default'`),
    readEmergencyStop(pool),
    configStore.getSnapshot(),
  ]);
  const control = ctrlRes.rows[0] ?? {
    town_id: 'default',
    global_rev: snap.version,
    epoch: emergencyStop.epoch,
    primary_instance: 'town-server-primary',
    lock_until: new Date(Date.now() + 3_600_000),
    stop_state: emergencyStop.stopped ? 'STOPPED' : 'RUNNING',
    stopped_by: emergencyStop.by,
    reason: null,
    stop_at: emergencyStop.at ? new Date(emergencyStop.at) : null,
    owner_timezone: String(snap.values['global.owner_timezone'] ?? 'Asia/Shanghai'),
    next_cutover: null,
    pending_timezone: null,
    pending_tz_rev: null,
    applied_tz_rev: 1,
    transfer_ref: null,
    updated_at: new Date(),
  };
  return { control, emergencyStop, configVersion: snap.version };
}

export async function previewTownResume(pool: Pool): Promise<{
  stopped: boolean;
  epoch: number;
  resumableTasks: number;
  blockedTasks: number;
  pausedZones: number;
  pendingOutboxUnknown: number;
}> {
  const stop = await readEmergencyStop(pool);
  const [tasks, zones, unknownOutbox] = await Promise.all([
    pool.query<{ resumable: string; blocked: string }>(
      `SELECT COUNT(*) FILTER (WHERE status IN ('QUEUED', 'SUSPENDED_QUOTA'))::text AS resumable,
              COUNT(*) FILTER (WHERE status IN ('SUSPENDED_APPROVAL', 'SUSPENDED_HUMAN_ASSIST', 'WAITING_ASYNC'))::text AS blocked
         FROM tasks`,
    ),
    pool.query<{ cnt: string }>(`SELECT COUNT(*)::text AS cnt FROM zones WHERE runtime_status = 'PAUSED'`),
    pool.query<{ cnt: string }>(`SELECT COUNT(*)::text AS cnt FROM delivery_outbox WHERE state = 'UNKNOWN'`),
  ]);
  return {
    stopped: stop.stopped,
    epoch: stop.epoch,
    resumableTasks: Number(tasks.rows[0]?.resumable ?? 0),
    blockedTasks: Number(tasks.rows[0]?.blocked ?? 0),
    pausedZones: Number(zones.rows[0]?.cnt ?? 0),
    pendingOutboxUnknown: Number(unknownOutbox.rows[0]?.cnt ?? 0),
  };
}

export async function listPolicyGrants(
  pool: Pool,
  filters: { principal?: string; resource?: string; status?: string; limit?: number } = {},
): Promise<PolicyGrantRow[]> {
  const conds: string[] = [];
  const params: unknown[] = [];
  if (filters.principal) {
    params.push(filters.principal);
    conds.push(`principal = $${params.length}`);
  }
  if (filters.resource) {
    params.push(filters.resource);
    conds.push(`resource = $${params.length}`);
  }
  if (filters.status) {
    params.push(filters.status);
    conds.push(`status = $${params.length}`);
  }
  const limit = Math.min(100, Math.max(1, Number(filters.limit ?? 50)));
  params.push(limit);
  const where = conds.length > 0 ? `WHERE ${conds.join(' AND ')}` : '';
  const res = await pool.query<PolicyGrantRow>(
    `SELECT * FROM policy_grants ${where} ORDER BY created_at DESC LIMIT $${params.length}`,
    params,
  );
  return res.rows;
}

export async function createPolicyGrant(
  pool: Pool,
  input: {
    readonly principal: string;
    readonly resource: string;
    readonly actions: string[];
    readonly limits?: Record<string, unknown>;
    readonly startsAt?: Date;
    readonly expiresAt?: Date | null;
    readonly approvedBy?: string;
    readonly status?: 'PENDING' | 'ACTIVE';
  },
): Promise<PolicyGrantRow> {
  const res = await pool.query<PolicyGrantRow>(
    `INSERT INTO policy_grants
       (principal, resource, actions, limits, starts_at, expires_at, approved_by, status)
     VALUES ($1, $2, $3::text[], $4::jsonb, $5, $6, $7, $8)
     RETURNING *`,
    [
      input.principal,
      input.resource,
      input.actions,
      JSON.stringify(input.limits ?? {}),
      (input.startsAt ?? new Date()).toISOString(),
      input.expiresAt ? input.expiresAt.toISOString() : null,
      input.approvedBy ?? 'OWNER',
      input.status ?? 'ACTIVE',
    ],
  );
  return res.rows[0]!;
}

export async function revokePolicyGrant(pool: Pool, grantId: string): Promise<PolicyGrantRow> {
  return withTransaction(pool, async (client) => {
    const locked = await client.query<PolicyGrantRow>(
      `SELECT * FROM policy_grants WHERE grant_id = $1 FOR UPDATE`,
      [grantId],
    );
    const cur = locked.rows[0];
    if (!cur) throw new GovernanceError('GRANT_NOT_FOUND', 'policy grant not found', 404);
    const upd = await client.query<PolicyGrantRow>(
      `UPDATE policy_grants
          SET status = 'REVOKED',
              revoked_at = COALESCE(revoked_at, NOW()),
              version = version + 1
        WHERE grant_id = $1
        RETURNING *`,
      [grantId],
    );
    return upd.rows[0]!;
  });
}

export async function listEffectivePermissions(
  pool: Pool,
  principal?: string,
): Promise<PolicyGrantRow[]> {
  const params: unknown[] = [];
  const extra = principal ? `AND principal = $1` : '';
  if (principal) params.push(principal);
  const res = await pool.query<PolicyGrantRow>(
    `SELECT * FROM policy_grants
      WHERE status = 'ACTIVE'
        AND revoked_at IS NULL
        AND starts_at <= NOW()
        AND (expires_at IS NULL OR expires_at > NOW())
        ${extra}
      ORDER BY created_at DESC`,
    params,
  );
  return res.rows;
}
