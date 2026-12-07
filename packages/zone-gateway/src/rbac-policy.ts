import type { AgentRole, LeasePlane } from '@ai-town/shared-types';

export type GatewayAccessPlane =
  | LeasePlane
  | 'TOWN_PUBLIC_READ'
  | 'DISPATCH'
  | 'PLAYBOOK_WRITE'
  | 'OPS_HEALING';

export interface RbacDecision {
  readonly allowed: boolean;
  readonly statusCode: 200 | 403;
  readonly reason: string;
}

export interface RbacContextOptions {
  /** Target zone of the active task when WORKER_NPC requests ACTION. */
  readonly assignedTaskZone?: string | null;
}

export class GatewayForbiddenError extends Error {
  readonly statusCode = 403 as const;

  constructor(message: string) {
    super(message);
    this.name = 'GatewayForbiddenError';
  }
}

const SUPERVISORY_ACTION_BLOCKED_ROLES = new Set<AgentRole>([
  'MAYOR',
  'MINISTRY_DIRECTOR',
  'ZONE_MANAGER',
  'SENTINEL',
  'CURATOR',
  'AUDITOR_MECHANIC',
  'SKILL_HUNTER',
  'NEXUS_CONDUCTOR',
]);

/**
 * Code-level RBAC matrix (Spec Ch. 6.2).
 * Supervisory/governance roles are hard-blocked (403) on ACTION; WORKER_NPC is blocked (403) on INSPECTION.
 */
export function canAccessPlane(
  role: AgentRole,
  plane: GatewayAccessPlane,
  agentHomeZone: string,
  targetZone: string,
  options: RbacContextOptions = {},
): RbacDecision {
  if (plane === 'TOWN_PUBLIC_READ') {
    return { allowed: true, statusCode: 200, reason: 'Public town read is open to all roles' };
  }

  if (plane === 'ACTION') {
    if (SUPERVISORY_ACTION_BLOCKED_ROLES.has(role)) {
      return {
        allowed: false,
        statusCode: 403,
        reason: `Role ${role} is hard-blocked from ACTION plane`,
      };
    }
    // WORKER_NPC
    if (options.assignedTaskZone !== undefined) {
      if (!options.assignedTaskZone || options.assignedTaskZone !== targetZone) {
        return {
          allowed: false,
          statusCode: 403,
          reason: `WORKER_NPC ACTION lease restricted to assigned task zone (${options.assignedTaskZone ?? 'none'}), got ${targetZone}`,
        };
      }
    }
    return { allowed: true, statusCode: 200, reason: 'WORKER_NPC ACTION granted for target zone' };
  }

  if (plane === 'INSPECTION') {
    if (role === 'WORKER_NPC') {
      return {
        allowed: false,
        statusCode: 403,
        reason: 'WORKER_NPC is hard-blocked from INSPECTION plane',
      };
    }
    if (role === 'MAYOR' || role === 'MINISTRY_DIRECTOR' || role === 'AUDITOR_MECHANIC') {
      return { allowed: true, statusCode: 200, reason: `${role} has global read-only INSPECTION` };
    }
    if (role === 'ZONE_MANAGER') {
      if (targetZone === agentHomeZone || targetZone === 'zone.depot') {
        return { allowed: true, statusCode: 200, reason: 'ZONE_MANAGER INSPECTION granted for home zone / depot' };
      }
      return {
        allowed: false,
        statusCode: 403,
        reason: `ZONE_MANAGER (${agentHomeZone}) cannot inspect external zone ${targetZone}`,
      };
    }
    if (role === 'SENTINEL') {
      return { allowed: true, statusCode: 200, reason: 'SENTINEL perception snapshot INSPECTION granted' };
    }
    if (role === 'CURATOR') {
      if (targetZone === 'zone.archives' || targetZone === 'zone.library' || targetZone === 'zone.depot') {
        return { allowed: true, statusCode: 200, reason: 'CURATOR archive/library INSPECTION granted' };
      }
      return {
        allowed: false,
        statusCode: 403,
        reason: `CURATOR cannot inspect zone ${targetZone}`,
      };
    }
    return {
      allowed: false,
      statusCode: 403,
      reason: `Role ${role} does not hold INSPECTION access on ${targetZone}`,
    };
  }

  if (plane === 'DISPATCH') {
    if (role === 'MAYOR' || role === 'MINISTRY_DIRECTOR' || role === 'SENTINEL' || role === 'AUDITOR_MECHANIC') {
      return { allowed: true, statusCode: 200, reason: `${role} DISPATCH granted` };
    }
    if (role === 'ZONE_MANAGER') {
      if (targetZone === agentHomeZone) {
        return { allowed: true, statusCode: 200, reason: 'ZONE_MANAGER DISPATCH granted for home zone' };
      }
      return {
        allowed: false,
        statusCode: 403,
        reason: `ZONE_MANAGER (${agentHomeZone}) cannot dispatch to ${targetZone}`,
      };
    }
    return { allowed: false, statusCode: 403, reason: `Role ${role} cannot dispatch tasks` };
  }

  if (plane === 'PLAYBOOK_WRITE') {
    if (role === 'CURATOR') {
      return { allowed: true, statusCode: 200, reason: 'CURATOR PLAYBOOK_WRITE granted' };
    }
    return { allowed: false, statusCode: 403, reason: `Only CURATOR may write playbooks (got ${role})` };
  }

  if (plane === 'OPS_HEALING') {
    if (role === 'AUDITOR_MECHANIC') {
      return { allowed: true, statusCode: 200, reason: 'AUDITOR_MECHANIC OPS_HEALING granted' };
    }
    return { allowed: false, statusCode: 403, reason: `Only AUDITOR_MECHANIC may run ops healing (got ${role})` };
  }

  return { allowed: false, statusCode: 403, reason: `Unknown plane ${String(plane)}` };
}

export function assertCanAccessPlane(
  role: AgentRole,
  plane: GatewayAccessPlane,
  agentHomeZone: string,
  targetZone: string,
  options: RbacContextOptions = {},
): void {
  const decision = canAccessPlane(role, plane, agentHomeZone, targetZone, options);
  if (!decision.allowed) {
    throw new GatewayForbiddenError(decision.reason);
  }
}
