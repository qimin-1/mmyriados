/**
 * Zone releases (D53), foundry builds (D54), capability waiters (D87), and
 * three-gate capability readiness (D93) — closes F08, F19, F20, T40, T43, T53, T75, L49.
 */
import crypto from 'node:crypto';
import { withTransaction } from '@ai-town/kernel-core';
import type { Pool, PoolClient } from 'pg';
import { sha256Json } from './delivery-intent-service.js';

export class ReleaseError extends Error {
  constructor(
    public readonly code: string,
    message: string,
    public readonly status: number,
    public readonly detail?: unknown,
  ) {
    super(message);
    this.name = 'ReleaseError';
  }
}

export interface ZoneReleaseRow {
  readonly release_id: string;
  readonly zone_id: string;
  readonly semver: string;
  readonly source: Record<string, unknown>;
  readonly digest: string;
  readonly package_path: string;
  readonly manifest: Record<string, unknown>;
  readonly tools: unknown[];
  readonly probes: unknown[];
  readonly data_version: number;
  readonly trust: string;
  readonly report_ref: string;
  readonly state: string;
  readonly created_at: Date;
  readonly updated_at: Date;
}

export interface CapabilityReadinessRow {
  readonly readiness_id: string;
  readonly release_id: string;
  readonly capability: string;
  readonly check_rev: string | number;
  readonly supervisor_ref: string;
  readonly duty_policy: Record<string, unknown>;
  readonly verifier_policy: Record<string, unknown>;
  readonly prerequisites: Record<string, unknown>;
  readonly subscription_receipts: unknown[];
  readonly trial_ref: string | null;
  readonly facts_digest: string;
  readonly state: 'REGISTERED' | 'PROVING' | 'READY' | 'BLOCKED' | 'RETIRED';
  readonly reasons: string[];
  readonly checked_at: Date;
  readonly review_at: Date;
}

export interface FoundryBuildRow {
  readonly build_id: string;
  readonly wish_key: string;
  readonly source_task_id: string | null;
  readonly zone_id: string | null;
  readonly candidate_set: unknown[];
  readonly selected_source: Record<string, unknown> | null;
  readonly recipe: Record<string, unknown>;
  readonly status: string;
  readonly round: number;
  readonly reports: unknown[];
  readonly release_id: string | null;
  readonly resume_point: Record<string, unknown>;
  readonly deadline_at: Date | null;
  readonly created_at: Date;
  readonly updated_at: Date;
}

export interface CapabilityWaiterRow {
  readonly waiter_id: string;
  readonly intake_id: string;
  readonly request_rev: string | number;
  readonly build_id: string;
  readonly wait_id: string | null;
  readonly expected_capability: Record<string, unknown>;
  readonly source_snapshot: Record<string, unknown>;
  readonly status: string;
  readonly matched_release_id: string | null;
  readonly resolved_ref: string | null;
  readonly created_at: Date;
  readonly updated_at: Date;
}

export async function stageZoneRelease(
  pool: Pool,
  input: {
    readonly zoneId: string;
    readonly semver: string;
    readonly source: Record<string, unknown>;
    readonly digest: string;
    readonly packagePath?: string;
    readonly manifest?: Record<string, unknown>;
    readonly tools?: unknown[];
    readonly probes?: unknown[];
    readonly dataVersion?: number;
  },
): Promise<ZoneReleaseRow> {
  const res = await pool.query<ZoneReleaseRow>(
    `INSERT INTO zone_releases
       (zone_id, semver, source, digest, package_path, manifest, tools, probes, data_version, state)
     VALUES ($1, $2, $3::jsonb, $4, $5, $6::jsonb, $7::jsonb, $8::jsonb, $9, 'STAGED')
     ON CONFLICT (zone_id, semver) DO UPDATE SET
       digest = CASE WHEN zone_releases.state = 'ACTIVE' THEN zone_releases.digest ELSE EXCLUDED.digest END,
       updated_at = NOW()
     RETURNING *`,
    [
      input.zoneId,
      input.semver,
      JSON.stringify(input.source),
      input.digest,
      input.packagePath ?? '',
      JSON.stringify(input.manifest ?? {}),
      JSON.stringify(input.tools ?? []),
      JSON.stringify(input.probes ?? []),
      input.dataVersion ?? 1,
    ],
  );
  return res.rows[0]!;
}

export async function listZoneReleases(pool: Pool, zoneId: string): Promise<ZoneReleaseRow[]> {
  const res = await pool.query<ZoneReleaseRow>(
    `SELECT * FROM zone_releases WHERE zone_id = $1 ORDER BY created_at DESC`,
    [zoneId],
  );
  return res.rows;
}

export async function verifyZoneRelease(
  pool: Pool,
  releaseId: string,
  reportRef = 'verified',
): Promise<ZoneReleaseRow> {
  const res = await pool.query<ZoneReleaseRow>(
    `UPDATE zone_releases
        SET state = CASE WHEN state IN ('STAGED', 'FAILED') THEN 'VERIFIED' ELSE state END,
            report_ref = $2,
            updated_at = NOW()
      WHERE release_id = $1
      RETURNING *`,
    [releaseId, reportRef],
  );
  if (!res.rows[0]) throw new ReleaseError('RELEASE_NOT_FOUND', 'zone release not found', 404);
  return res.rows[0];
}

export async function trialZoneRelease(
  pool: Pool,
  releaseId: string,
  input: { readonly passed: boolean; readonly trialRef: string; readonly capability?: string },
): Promise<{ release: ZoneReleaseRow; readiness: CapabilityReadinessRow }> {
  return withTransaction(pool, async (client) => {
    const relRes = await client.query<ZoneReleaseRow>(
      `SELECT * FROM zone_releases WHERE release_id = $1 FOR UPDATE`,
      [releaseId],
    );
    const rel = relRes.rows[0];
    if (!rel) throw new ReleaseError('RELEASE_NOT_FOUND', 'zone release not found', 404);
    const nextState = input.passed ? 'TRIAL_PASSED' : 'FAILED';
    const updRel = await client.query<ZoneReleaseRow>(
      `UPDATE zone_releases SET state = $2, report_ref = $3, updated_at = NOW() WHERE release_id = $1 RETURNING *`,
      [releaseId, nextState, input.trialRef],
    );
    const cap = input.capability ?? String(rel.manifest['capability'] ?? `${rel.zone_id}.default`);
    const readiness = await upsertReadinessTx(client, rel.release_id, cap, {
      trialRef: input.passed ? input.trialRef : null,
    });
    return { release: updRel.rows[0]!, readiness };
  });
}

async function upsertReadinessTx(
  client: PoolClient,
  releaseId: string,
  capability: string,
  patch: {
    supervisorRef?: string;
    subscriptionReceipts?: unknown[];
    trialRef?: string | null;
    dutyPolicy?: Record<string, unknown>;
    verifierPolicy?: Record<string, unknown>;
  },
): Promise<CapabilityReadinessRow> {
  const curRes = await client.query<CapabilityReadinessRow>(
    `SELECT * FROM capability_readiness
      WHERE release_id = $1 AND capability = $2
      ORDER BY check_rev DESC LIMIT 1`,
    [releaseId, capability],
  );
  const prev = curRes.rows[0];
  const nextRev = prev ? Number(prev.check_rev) + 1 : 1;
  const supervisorRef = patch.supervisorRef !== undefined ? patch.supervisorRef : (prev?.supervisor_ref ?? '');
  const subscriptionReceipts =
    patch.subscriptionReceipts !== undefined ? patch.subscriptionReceipts : (prev?.subscription_receipts ?? []);
  const trialRef = patch.trialRef !== undefined ? patch.trialRef : (prev?.trial_ref ?? null);
  const dutyPolicy = patch.dutyPolicy ?? prev?.duty_policy ?? {};
  const verifierPolicy = patch.verifierPolicy ?? prev?.verifier_policy ?? {};

  const reasons: string[] = [];
  if (!supervisorRef) reasons.push('MISSING_SUPERVISOR_OR_DEPUTY');
  if (!Array.isArray(subscriptionReceipts) || subscriptionReceipts.length === 0) {
    reasons.push('MISSING_SUBSCRIPTION_RECEIPT');
  }
  if (!trialRef) reasons.push('MISSING_INDEPENDENT_TRIAL');

  const state: CapabilityReadinessRow['state'] = reasons.length === 0 ? 'READY' : 'BLOCKED';
  const digest = sha256Json({ supervisorRef, subscriptionReceipts, trialRef });

  const ins = await client.query<CapabilityReadinessRow>(
    `INSERT INTO capability_readiness
       (release_id, capability, check_rev, supervisor_ref, duty_policy, verifier_policy,
        subscription_receipts, trial_ref, facts_digest, state, reasons)
     VALUES ($1, $2, $3, $4, $5::jsonb, $6::jsonb, $7::jsonb, $8, $9, $10, $11::jsonb)
     RETURNING *`,
    [
      releaseId,
      capability,
      nextRev,
      supervisorRef,
      JSON.stringify(dutyPolicy),
      JSON.stringify(verifierPolicy),
      JSON.stringify(subscriptionReceipts),
      trialRef,
      digest,
      state,
      JSON.stringify(reasons),
    ],
  );
  return ins.rows[0]!;
}

export async function recheckCapabilityReadiness(
  pool: Pool,
  input: {
    readonly releaseId: string;
    readonly capability: string;
    readonly supervisorRef?: string;
    readonly subscriptionReceipts?: unknown[];
    readonly trialRef?: string | null;
  },
): Promise<CapabilityReadinessRow> {
  return withTransaction(pool, async (client) => upsertReadinessTx(client, input.releaseId, input.capability, input));
}

export async function listCapabilityReadiness(
  pool: Pool,
  filters: { releaseId?: string; state?: string } = {},
): Promise<CapabilityReadinessRow[]> {
  const conds: string[] = [];
  const params: unknown[] = [];
  if (filters.releaseId) {
    params.push(filters.releaseId);
    conds.push(`release_id = $${params.length}`);
  }
  if (filters.state) {
    params.push(filters.state);
    conds.push(`state = $${params.length}`);
  }
  const where = conds.length > 0 ? `WHERE ${conds.join(' AND ')}` : '';
  const res = await pool.query<CapabilityReadinessRow>(
    `SELECT * FROM capability_readiness ${where} ORDER BY checked_at DESC LIMIT 100`,
    params,
  );
  return res.rows;
}

export async function activateZoneRelease(
  pool: Pool,
  releaseId: string,
  capability?: string,
): Promise<{ release: ZoneReleaseRow; readiness: CapabilityReadinessRow; boundWaiters: number }> {
  return withTransaction(pool, async (client) => {
    const relRes = await client.query<ZoneReleaseRow>(
      `SELECT * FROM zone_releases WHERE release_id = $1 FOR UPDATE`,
      [releaseId],
    );
    const rel = relRes.rows[0];
    if (!rel) throw new ReleaseError('RELEASE_NOT_FOUND', 'zone release not found', 404);
    const cap = capability ?? String(rel.manifest['capability'] ?? `${rel.zone_id}.default`);
    const rdRes = await client.query<CapabilityReadinessRow>(
      `SELECT * FROM capability_readiness
        WHERE release_id = $1 AND capability = $2
        ORDER BY check_rev DESC LIMIT 1`,
      [releaseId, cap],
    );
    const rd = rdRes.rows[0];
    // T75 / F08: never activate a release unless all three readiness prerequisites pass.
    if (!rd || rd.state !== 'READY') {
      throw new ReleaseError(
        'CAPABILITY_NOT_READY',
        'release cannot activate until subscriptions, duty staffing, and trial all pass',
        409,
        { reasons: rd?.reasons ?? ['READINESS_NOT_PROVEN'] },
      );
    }

    await client.query(
      `UPDATE zone_releases SET state = 'RETIRED', updated_at = NOW()
        WHERE zone_id = $1 AND state = 'ACTIVE' AND release_id <> $2`,
      [rel.zone_id, releaseId],
    );
    const upd = await client.query<ZoneReleaseRow>(
      `UPDATE zone_releases SET state = 'ACTIVE', updated_at = NOW() WHERE release_id = $1 RETURNING *`,
      [releaseId],
    );

    // D87 / T53: resolve each waiter independently after re-checking intake status.
    const waiters = await client.query<CapabilityWaiterRow & { intake_status: string }>(
      `SELECT w.*, i.status AS intake_status
         FROM capability_waiters w
         JOIN service_intakes i ON i.intake_id = w.intake_id
        WHERE w.status IN ('WAITING', 'CHECKING', 'BLOCKED')
          AND EXISTS (
            SELECT 1 FROM foundry_builds b
             WHERE b.build_id = w.build_id AND b.release_id = $1
          )
        FOR UPDATE OF w`,
      [releaseId],
    );

    let boundWaiters = 0;
    for (const w of waiters.rows) {
      if (w.intake_status === 'CANCELLED' || w.intake_status === 'SUPERSEDED' || w.intake_status === 'EXPIRED') {
        await client.query(
          `UPDATE capability_waiters SET status = 'CANCELLED', last_check = NOW(), updated_at = NOW() WHERE waiter_id = $1`,
          [w.waiter_id],
        );
        continue;
      }
      if (w.intake_status === 'WAITING_AUTH') {
        await client.query(
          `UPDATE capability_waiters SET status = 'BLOCKED', matched_release_id = $2, last_check = NOW(), updated_at = NOW() WHERE waiter_id = $1`,
          [w.waiter_id, releaseId],
        );
        continue;
      }
      await client.query(
        `UPDATE capability_waiters
            SET status = 'RESOLVED',
                matched_release_id = $2,
                resolved_ref = $3,
                last_check = NOW(),
                updated_at = NOW()
          WHERE waiter_id = $1`,
        [w.waiter_id, releaseId, `release:${releaseId}`],
      );
      await client.query(
        `UPDATE service_intakes
            SET status = 'READY',
                blocker = '{}'::jsonb,
                version = version + 1,
                updated_at = NOW()
          WHERE intake_id = $1 AND status = 'WAITING_CAPABILITY'`,
        [w.intake_id],
      );
      boundWaiters += 1;
    }

    return { release: upd.rows[0]!, readiness: rd, boundWaiters };
  });
}

export async function diffZoneReleases(
  pool: Pool,
  zoneId: string,
  releaseId: string,
): Promise<{ release: ZoneReleaseRow; activeRelease: ZoneReleaseRow | null; breakingDataChange: boolean }> {
  const res = await pool.query<ZoneReleaseRow>(
    `SELECT * FROM zone_releases WHERE zone_id = $1 ORDER BY created_at DESC`,
    [zoneId],
  );
  const target = res.rows.find((r) => r.release_id === releaseId);
  if (!target) throw new ReleaseError('RELEASE_NOT_FOUND', 'zone release not found', 404);
  const active = res.rows.find((r) => r.state === 'ACTIVE' && r.release_id !== releaseId) ?? null;
  const breakingDataChange = active !== null && target.data_version !== active.data_version;
  return { release: target, activeRelease: active, breakingDataChange };
}

export async function createOrGetFoundryBuild(
  pool: Pool,
  input: {
    readonly wishKey: string;
    readonly sourceTaskId?: string | null;
    readonly zoneId?: string | null;
    readonly candidateSet?: unknown[];
    readonly recipe?: Record<string, unknown>;
    readonly timeoutSec?: number;
  },
): Promise<FoundryBuildRow> {
  const deadline = new Date(Date.now() + Math.max(30, input.timeoutSec ?? 300) * 1000);
  const res = await pool.query<FoundryBuildRow>(
    `INSERT INTO foundry_builds
       (wish_key, source_task_id, zone_id, candidate_set, recipe, status, deadline_at)
     VALUES ($1, $2, $3, $4::jsonb, $5::jsonb, 'QUEUED', $6)
     ON CONFLICT (wish_key) DO UPDATE SET updated_at = NOW()
     RETURNING *`,
    [
      input.wishKey,
      input.sourceTaskId ?? null,
      input.zoneId ?? null,
      JSON.stringify(input.candidateSet ?? []),
      JSON.stringify(input.recipe ?? {}),
      deadline.toISOString(),
    ],
  );
  return res.rows[0]!;
}

export async function listFoundryBuilds(pool: Pool, status?: string): Promise<FoundryBuildRow[]> {
  const params: unknown[] = [];
  const where = status ? ((params.push(status), `WHERE status = $1`)) : '';
  const res = await pool.query<FoundryBuildRow>(
    `SELECT * FROM foundry_builds ${where} ORDER BY created_at DESC LIMIT 100`,
    params,
  );
  return res.rows;
}

export async function getFoundryBuild(pool: Pool, buildId: string): Promise<FoundryBuildRow | null> {
  const res = await pool.query<FoundryBuildRow>(`SELECT * FROM foundry_builds WHERE build_id = $1`, [buildId]);
  return res.rows[0] ?? null;
}

export async function transitionFoundryBuild(
  pool: Pool,
  buildId: string,
  patch: {
    readonly status?: string;
    readonly selectedSource?: Record<string, unknown>;
    readonly releaseId?: string;
    readonly report?: Record<string, unknown>;
    readonly bumpRound?: boolean;
  },
): Promise<FoundryBuildRow> {
  return withTransaction(pool, async (client) => {
    const locked = await client.query<FoundryBuildRow>(
      `SELECT * FROM foundry_builds WHERE build_id = $1 FOR UPDATE`,
      [buildId],
    );
    const cur = locked.rows[0];
    if (!cur) throw new ReleaseError('BUILD_NOT_FOUND', 'foundry build not found', 404);
    const reports = patch.report ? [...cur.reports, patch.report] : cur.reports;
    const upd = await client.query<FoundryBuildRow>(
      `UPDATE foundry_builds
          SET status = COALESCE($2::varchar, status),
              selected_source = COALESCE($3::jsonb, selected_source),
              release_id = COALESCE($4::uuid, release_id),
              reports = $5::jsonb,
              round = round + CASE WHEN $6 THEN 1 ELSE 0 END,
              updated_at = NOW()
        WHERE build_id = $1
        RETURNING *`,
      [
        buildId,
        patch.status ?? null,
        patch.selectedSource ? JSON.stringify(patch.selectedSource) : null,
        patch.releaseId ?? null,
        JSON.stringify(reports),
        patch.bumpRound ?? false,
      ],
    );
    return upd.rows[0]!;
  });
}

export async function attachCapabilityWaiter(
  pool: Pool,
  input: {
    readonly intakeId: string;
    readonly buildId: string;
    readonly expectedCapability: Record<string, unknown>;
    readonly requestRev?: number;
  },
): Promise<CapabilityWaiterRow> {
  const reqRev = input.requestRev ?? 1;
  const res = await pool.query<CapabilityWaiterRow>(
    `INSERT INTO capability_waiters
       (intake_id, request_rev, build_id, expected_capability, status)
     VALUES ($1, $2, $3, $4::jsonb, 'WAITING')
     ON CONFLICT (intake_id, request_rev, build_id) DO UPDATE SET updated_at = NOW()
     RETURNING *`,
    [input.intakeId, reqRev, input.buildId, JSON.stringify(input.expectedCapability)],
  );
  return res.rows[0]!;
}

export async function listIntakeWaiters(pool: Pool, intakeId: string): Promise<CapabilityWaiterRow[]> {
  const res = await pool.query<CapabilityWaiterRow>(
    `SELECT * FROM capability_waiters WHERE intake_id = $1 ORDER BY created_at DESC`,
    [intakeId],
  );
  return res.rows;
}

export function computeReleaseDigest(input: unknown): string {
  return crypto.createHash('sha256').update(JSON.stringify(input ?? {}), 'utf8').digest('hex');
}
