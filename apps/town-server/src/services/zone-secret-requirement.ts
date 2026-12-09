/**
 * Parks a build that needs an owner secret the vault does not have (spec §7.2.4).
 *
 * The spec's step 4 is: when the authored zone needs an external account
 * credential, suspend and pop the `zone.vault` intake card; once it is saved the
 * build resumes blind-filled. Nothing implemented that, so a zone whose adapter
 * calls an API failed inside the authoring round with a tool error and was
 * reported as "the model could not write the adapter" — losing the build and
 * telling the operator nothing about what was actually missing.
 *
 * This module only decides and describes. Creating the approval row is the
 * approval subsystem's job, same as the admission gate.
 */

export interface MissingSecretReport {
  readonly requiresSecrets: boolean;
  readonly missing: readonly string[];
  /** Human-readable, for the approval card and the task summary. */
  readonly summary: string;
}

/**
 * Which of a manifest's declared secret aliases the vault has not configured.
 *
 * `allowed_secret_aliases` is the manifest's own vocabulary for "this zone may
 * read these secrets", so it doubles as the requirement list. An empty list
 * means the zone needs no credential and never parks.
 */
export function findMissingSecrets(input: {
  readonly declaredAliases: readonly string[];
  readonly configured: (alias: string) => boolean;
}): MissingSecretReport {
  const missing: string[] = [];
  for (const alias of input.declaredAliases) {
    if (!alias) continue;
    if (!input.configured(alias)) missing.push(alias);
  }

  if (missing.length === 0) {
    return { requiresSecrets: false, missing: [], summary: 'no missing secrets' };
  }

  return {
    requiresSecrets: true,
    missing,
    summary:
      `zone needs ${String(missing.length)} secret(s) that the vault does not have: ` +
      missing.join(', '),
  };
}

export interface SecretParkDecision {
  readonly requiresApproval: boolean;
  readonly reason: string;
  /** Present exactly when the build must wait for an owner secret. */
  readonly request?: {
    readonly agentId: string;
    readonly zoneId: string;
    readonly riskCategory: 'QUOTA_TOPUP' | 'PROD_CONFIG';
    readonly actionSummary: string;
    readonly frozenCallArgs: Readonly<Record<string, unknown>>;
  };
}

/**
 * Decides whether the build has to wait for a vault entry.
 *
 * The risk category is `PROD_CONFIG`: the owner is being asked to place a real
 * credential into the system, which is exactly the kind of change the approval
 * table exists to record. `QUOTA_TOPUP` would be wrong — nothing is being paid.
 */
export function decideSecretPark(input: {
  readonly zoneId: string;
  readonly displayName: string;
  readonly report: MissingSecretReport;
  readonly agentId?: string;
}): SecretParkDecision {
  if (!input.report.requiresSecrets) {
    return { requiresApproval: false, reason: 'all declared secrets are configured' };
  }

  return {
    requiresApproval: true,
    reason: input.report.summary,
    request: {
      agentId: input.agentId ?? 'foundry-architect',
      zoneId: input.zoneId,
      riskCategory: 'PROD_CONFIG',
      actionSummary: `Zone ${input.zoneId} needs vault secrets: ${input.report.missing.join(', ')}`,
      frozenCallArgs: {
        action: 'ZONE_SECRET_REQUIRED',
        zoneId: input.zoneId,
        displayName: input.displayName,
        missingSecrets: input.report.missing,
        // The console renders the vault intake card from this list.
        vaultIntakeAliases: input.report.missing,
      },
    },
  };
}