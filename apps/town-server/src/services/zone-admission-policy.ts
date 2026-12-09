/**
 * Whether a new-zone install needs owner approval (spec §1.3 / §7.2 step 5).
 *
 * `NEW_ZONE_INSTALL` exists in the risk-category enum and nothing ever produced
 * it: a foundry build registered itself into `zones` and the 3D town in every
 * autonomy mode, so the guarded modes behaved exactly like the open one.
 *
 * This module is deliberately pure: it decides and describes, and hands the
 * description back. Recording the request belongs to the approval subsystem, so
 * the statement that inserts a pending approval lives in one layer only and
 * this policy stays trivially testable.
 */
export type AutonomyMode = 'FULL_OPEN_SANDBOX' | 'BALANCED_GUARDED' | 'STRICT_SUPERVISED';

export interface ZoneAdmissionRequest {
  readonly agentId: string;
  readonly zoneId: string;
  readonly riskCategory: 'NEW_ZONE_INSTALL';
  readonly actionSummary: string;
  readonly frozenCallArgs: Readonly<Record<string, unknown>>;
}

export interface ZoneAdmissionDecision {
  readonly requiresApproval: boolean;
  readonly reason: string;
  /** Present exactly when approval is required. */
  readonly request?: ZoneAdmissionRequest;
}

/** True when this autonomy mode wants a human to see a new zone first. */
export function zoneNeedsApproval(mode: AutonomyMode): boolean {
  return mode === 'BALANCED_GUARDED' || mode === 'STRICT_SUPERVISED';
}

/**
 * Decides whether the published package must wait.
 *
 * Called before any slot allocation or file copy: allocating a grid slot for a
 * zone that may be rejected would leave a hole, and copying the package would
 * put it where the runtime could already load it.
 */
export function decideZoneAdmission(input: {
  readonly zoneId: string;
  readonly displayName: string;
  readonly stagedDir: string;
  readonly autonomyMode: AutonomyMode;
  readonly agentId?: string;
}): ZoneAdmissionDecision {
  if (!zoneNeedsApproval(input.autonomyMode)) {
    return {
      requiresApproval: false,
      reason: `${input.autonomyMode} registers immediately`,
    };
  }

  return {
    requiresApproval: true,
    reason: `${input.autonomyMode} requires approval for a new zone`,
    request: {
      agentId: input.agentId ?? 'foundry-architect',
      zoneId: input.zoneId,
      riskCategory: 'NEW_ZONE_INSTALL',
      actionSummary: `Register new zone ${input.zoneId} (${input.displayName})`,
      frozenCallArgs: {
        action: 'NEW_ZONE_INSTALL',
        zoneId: input.zoneId,
        displayName: input.displayName,
        stagedDir: input.stagedDir,
      },
    },
  };
}
