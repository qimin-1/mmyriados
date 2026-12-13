/**
 * The two approval writers the foundry uses when it cannot proceed.
 *
 * Both are "blocked, needs the owner" records: a new zone that the autonomy mode
 * will not install unattended, and a staged package that declares vault secrets the
 * vault does not have. Each one writes the approval row, then announces it — the
 * alert is what the console and the phone turn into a card.
 *
 * They live here rather than in `index.ts` because that file is on the 800-line rail
 * and because these are one capability with one rule: a blocked build records WHY.
 */
import path from 'node:path';
import fs from 'node:fs';

import type { Pool } from 'pg';

import type { TownServerContext } from '../context.js';
import { approvalExpiresAt } from './approval-ttl.js';
import { decideSecretPark, findMissingSecrets } from './zone-secret-requirement.js';
import { decideZoneAdmission } from './zone-admission-policy.js';

/** What the orchestrator needs back: whether it must wait for the owner. */
export interface FoundryGateDecision {
  readonly requiresApproval: boolean;
  readonly approvalId?: string;
  readonly reason: string;
}

/** Reads `global.autonomy_mode` at call time; a change applies to the next build. */
async function currentAutonomyMode(ctx: TownServerContext): Promise<
  'FULL_OPEN_SANDBOX' | 'BALANCED_GUARDED' | 'STRICT_SUPERVISED'
> {
  const mode = await ctx.configStore
    .getValue('global.autonomy_mode')
    .then((value) => (typeof value === 'string' ? value : 'FULL_OPEN_SANDBOX'))
    .catch(() => 'FULL_OPEN_SANDBOX');
  return mode as 'FULL_OPEN_SANDBOX' | 'BALANCED_GUARDED' | 'STRICT_SUPERVISED';
}

/**
 * Registers a staged zone, or records why the owner has to release it first.
 *
 * The policy decision lives in `decideZoneAdmission`; this function owns the row and
 * the announcement, so the policy module stays free of SQL.
 */
export function createZoneRegisterGate(ctx: TownServerContext, pool: Pool) {
  return async (input: {
    zoneId: string;
    displayName: string;
    stagedDir: string;
    taskId: string;
  }): Promise<FoundryGateDecision> => {
    const decision = decideZoneAdmission({
      zoneId: input.zoneId,
      displayName: input.displayName,
      stagedDir: input.stagedDir,
      autonomyMode: await currentAutonomyMode(ctx),
    });
    if (!decision.requiresApproval || !decision.request) {
      return { requiresApproval: false, reason: decision.reason };
    }

    const res = await pool.query<{ approval_id: string }>(
      `INSERT INTO approval_requests
         (task_id, agent_id, zone_id, risk_category, action_summary, frozen_call_args, status, expires_at)
       VALUES ($1, $2, $3, $4, $5, $6::jsonb, 'PENDING', $7)
       RETURNING approval_id`,
      [
        input.taskId,
        decision.request.agentId,
        decision.request.zoneId,
        decision.request.riskCategory,
        decision.request.actionSummary,
        JSON.stringify({ ...decision.request.frozenCallArgs, stagedDir: input.stagedDir }),
        approvalExpiresAt(),
      ],
    );
    const approvalId = res.rows[0]!.approval_id;
    ctx.wsHub.publishAlert('APPROVAL_REQUIRED', {
      approvalId,
      riskCategory: 'NEW_ZONE_INSTALL',
      zoneId: input.zoneId,
      actionSummary: decision.request.actionSummary,
    });
    return { requiresApproval: true, approvalId, reason: decision.reason };
  };
}

/**
 * Parks a build whose manifest names secrets the vault lacks (spec §7.2 step 4).
 *
 * The manifest is read from the staged package, not from `zones`: nothing is
 * registered yet, and a missing manifest is "nothing to inspect", not a failure.
 */
export function createSecretParkGate(ctx: TownServerContext, pool: Pool) {
  return async (input: {
    zoneId: string;
    displayName: string;
    stagedDir: string;
    taskId: string;
  }): Promise<{ requiresOwner: boolean; approvalId?: string; reason: string }> => {
    // `node:fs` here is the synchronous API; the manifest is small and this runs once
    // per published zone.
    let manifestRaw: string;
    try {
      manifestRaw = fs.readFileSync(path.join(input.stagedDir, 'zone.manifest.json'), 'utf8');
    } catch {
      return { requiresOwner: false, reason: 'no manifest to inspect' };
    }

    let declared: string[] = [];
    try {
      const parsed = JSON.parse(manifestRaw) as { allowed_secret_aliases?: unknown };
      declared = Array.isArray(parsed.allowed_secret_aliases)
        ? parsed.allowed_secret_aliases.filter((a): a is string => typeof a === 'string')
        : [];
    } catch {
      return { requiresOwner: false, reason: 'manifest is not valid JSON' };
    }
    if (declared.length === 0) return { requiresOwner: false, reason: 'zone declares no secrets' };

    const report = findMissingSecrets({
      declaredAliases: declared,
      configured: (alias) => ctx.vaultCipher.hasSecret(alias),
    });
    const park = decideSecretPark({
      zoneId: input.zoneId,
      displayName: input.displayName,
      report,
    });
    if (!park.requiresApproval || !park.request) {
      return { requiresOwner: false, reason: park.reason };
    }

    const res = await pool.query<{ approval_id: string }>(
      `INSERT INTO approval_requests
         (task_id, agent_id, zone_id, risk_category, action_summary, frozen_call_args, status, expires_at)
       VALUES ($1, $2, $3, $4, $5, $6::jsonb, 'PENDING', $7)
       RETURNING approval_id`,
      [
        input.taskId,
        park.request.agentId,
        park.request.zoneId,
        park.request.riskCategory,
        park.request.actionSummary,
        JSON.stringify({ ...park.request.frozenCallArgs, stagedDir: input.stagedDir }),
        approvalExpiresAt(),
      ],
    );
    const approvalId = res.rows[0]!.approval_id;
    // The console turns this into the vault intake card; the phone shows a card.
    ctx.wsHub.publishAlert('VAULT_SECRET_REQUIRED', {
      approvalId,
      zoneId: input.zoneId,
      aliases: park.request.frozenCallArgs['vaultIntakeAliases'],
      summary: park.request.actionSummary,
    });
    return { requiresOwner: true, approvalId, reason: park.reason };
  };
}
