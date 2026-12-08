/**
 * Role → tool matrix for the 24 kernel meta-tools (spec 10.4).
 *
 * The gateway already enforces plane-level RBAC (ACTION vs INSPECTION), but that
 * is about which zone a role may occupy, not which tools it may call. This matrix
 * is the second gate: a WORKER_NPC must not be able to dispatch tasks to itself,
 * and only the mayor may rewrite town config.
 *
 * Kept as data so it can be asserted in a test rather than discovered in prod.
 */

import type { AgentRole } from '@ai-town/shared-types';

/** Every kernel meta-tool, grouped exactly as spec 10.4 groups them. */
export const UNIVERSAL_TOOLS = [
  'borrow_skill',
  'connect_zone',
  'disconnect_zone',
  'peek_town_context',
  'read_log_slice',
  'send_agent_message',
] as const;

export const MANAGEMENT_TOOLS = [
  'approve_or_reject_task',
  'browse_archive_tree',
  'cancel_agent_schedule',
  'core_memory_append',
  'core_memory_replace',
  'create_agent_schedule',
  'dispatch_task',
  'grant_reserve_quota',
  'inspect_state_probe',
  'inspect_terminal_tail',
  'inspect_workspace_diff',
  'list_my_schedules',
  'open_war_room',
  'spawn_tidal_clones',
  'update_agent_schedule',
  'update_strategic_horizon',
  'update_town_config',
] as const;

/** Zone-operational tools that the dispatcher also understands. */
export const ZONE_TOOLS = [
  'save_depot_artifact',
  'request_human_screen_assist',
  'register_async_job',
  'upsert_life_concierge_item',
] as const;

export type KernelToolName =
  | (typeof UNIVERSAL_TOOLS)[number]
  | (typeof MANAGEMENT_TOOLS)[number]
  | (typeof ZONE_TOOLS)[number];

/** Roles that may call management tools (spec 4.1 "管理层专有"). */
const MANAGEMENT_ROLES = new Set<AgentRole>([
  'MAYOR',
  'MINISTRY_DIRECTOR',
  'ZONE_MANAGER',
  'CURATOR',
  'AUDITOR_MECHANIC',
  'NEXUS_CONDUCTOR',
  'SKILL_HUNTER',
]);

/** Tools only the mayor may call, regardless of otherwise being management. */
const MAYOR_ONLY = new Set<string>(['update_town_config']);

/**
 * Decides whether `role` may call `toolName`.
 *
 * Unknown tools are allowed through: they are dynamic zone business tools that
 * the zone manifest declared, and the zone's own lease is the gate for those.
 */
export function canCallTool(role: AgentRole, toolName: string): boolean {
  if ((UNIVERSAL_TOOLS as readonly string[]).includes(toolName)) return true;
  if ((ZONE_TOOLS as readonly string[]).includes(toolName)) return true;

  if (!(MANAGEMENT_TOOLS as readonly string[]).includes(toolName)) {
    // Dynamic zone tool: permitted, gated by the zone lease instead.
    return true;
  }

  if (MAYOR_ONLY.has(toolName)) {
    return role === 'MAYOR';
  }
  return MANAGEMENT_ROLES.has(role);
}

/** Tools visible to a role, for building the request manifest. */
export function toolsForRole(role: AgentRole, allToolNames: readonly string[]): string[] {
  return allToolNames.filter((name) => canCallTool(role, name));
}
