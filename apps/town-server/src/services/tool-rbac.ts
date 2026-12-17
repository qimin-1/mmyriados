/**
 * Role → tool matrix for the 24 kernel meta-tools (spec 10.4).
 *
 * The gateway already enforces plane-level RBAC (ACTION vs INSPECTION), but that
 * is about which zone a role may occupy, not which tools it may call. This matrix
 * is the second gate: a WORKER_NPC must not be able to dispatch tasks to itself,
 * and only the mayor may rewrite town config.
 *
 * Written per tool rather than as one "management" set. The old set merged `CURATOR`,
 * `AUDITOR_MECHANIC`, `NEXUS_CONDUCTOR` and `SKILL_HUNTER` with the mayor, which handed
 * the skill hunter `dispatch_task` and `update_strategic_horizon` — a role whose whole
 * job is indexing skills. It also returned `true` for every zone tool before reading the
 * role at all, so a WORKER_NPC could take the owner's screen with
 * `request_human_screen_assist`.
 *
 * Kept as data so it can be asserted in a test rather than discovered in prod.
 */

import type { AgentRole } from '@ai-town/shared-types';

/** Every kernel meta-tool, grouped exactly as spec 10.4 groups them. */
export const UNIVERSAL_TOOLS = [
  'borrow_skill',
  'connect_zone',
  'disconnect_zone',
  'list_my_schedules',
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
  'list_capability_waiters',
  'open_war_room',
  'preview_dependency_change',
  'propose_skill',
  'request_capability',
  'request_maintenance',
  'request_reserve_quota',
  'spawn_tidal_clones',
  'update_agent_schedule',
  'update_strategic_horizon',
  'submit_playbook',
  'update_town_config',
] as const;

/** Zone-operational tools that the dispatcher also understands. */
export const ZONE_TOOLS = [
  'save_depot_artifact',
  'request_human_screen_assist',
  'register_async_job',
  'upsert_life_concierge_item',
  'report_sensor_event',
  'propose_adapter',
  'build_trial',
  'run_acceptance',
  'get_goal_readiness',
  'get_handover_status',
  'request_wait_recheck',
] as const;

export type KernelToolName =
  | (typeof UNIVERSAL_TOOLS)[number]
  | (typeof MANAGEMENT_TOOLS)[number]
  | (typeof ZONE_TOOLS)[number];

/**
 * The roles that count as management, for a rule written as `*`.
 *
 * `WORKER_NPC` and `SENTINEL` are deliberately absent: neither manages anything, and the
 * sentinel's job is to watch the town rather than to run it.
 */
export const MANAGEMENT_ROLE_UNIVERSE: readonly AgentRole[] = [
  'MAYOR',
  'MINISTRY_DIRECTOR',
  'ZONE_MANAGER',
  'CURATOR',
  'AUDITOR_MECHANIC',
  'NEXUS_CONDUCTOR',
  'SKILL_HUNTER',
];

/**
 * Which roles may call each management tool.
 *
 * Source: spec §4.1 "管理层专有", with the per-role split the spec names in prose. `*`
 * means every role in `MANAGEMENT_ROLE_UNIVERSE`.
 */
export const MANAGEMENT_MATRIX: Record<string, readonly AgentRole[] | '*'> = {
  // Only the inspectorate and the role that owns the work may close it.
  approve_or_reject_task: ['MAYOR', 'MINISTRY_DIRECTOR', 'ZONE_MANAGER', 'AUDITOR_MECHANIC'],
  browse_archive_tree: '*',
  cancel_agent_schedule: ['MAYOR', 'MINISTRY_DIRECTOR', 'ZONE_MANAGER'],
  core_memory_append: '*',
  core_memory_replace: '*',
  create_agent_schedule: ['MAYOR', 'MINISTRY_DIRECTOR', 'ZONE_MANAGER'],
  dispatch_task: ['MAYOR', 'MINISTRY_DIRECTOR', 'ZONE_MANAGER'],
  grant_reserve_quota: ['MAYOR', 'MINISTRY_DIRECTOR'],
  inspect_state_probe: [
    'MAYOR',
    'MINISTRY_DIRECTOR',
    'ZONE_MANAGER',
    'AUDITOR_MECHANIC',
    'NEXUS_CONDUCTOR',
  ],
  inspect_terminal_tail: [
    'MAYOR',
    'MINISTRY_DIRECTOR',
    'ZONE_MANAGER',
    'AUDITOR_MECHANIC',
    'NEXUS_CONDUCTOR',
  ],
  inspect_workspace_diff: [
    'MAYOR',
    'MINISTRY_DIRECTOR',
    'ZONE_MANAGER',
    'AUDITOR_MECHANIC',
    'NEXUS_CONDUCTOR',
  ],
  open_war_room: ['MAYOR', 'MINISTRY_DIRECTOR', 'NEXUS_CONDUCTOR'],
  spawn_tidal_clones: ['MAYOR', 'MINISTRY_DIRECTOR'],
  update_agent_schedule: ['MAYOR', 'MINISTRY_DIRECTOR', 'ZONE_MANAGER'],
  update_strategic_horizon: ['MAYOR', 'MINISTRY_DIRECTOR'],
  list_capability_waiters: '*',
  preview_dependency_change: ['NEXUS_CONDUCTOR'],
  propose_skill: ['SKILL_HUNTER'],
  request_capability: '*',
  request_maintenance: ['AUDITOR_MECHANIC'],
  request_reserve_quota: ['MAYOR', 'MINISTRY_DIRECTOR', 'ZONE_MANAGER'],
  submit_playbook: ['CURATOR'],
  update_town_config: ['MAYOR'],
};

/**
 * Which roles may call each zone tool.
 *
 * Two of these act on the owner directly: `request_human_screen_assist` takes over their
 * screen and `upsert_life_concierge_item` writes their personal list. Neither is a
 * worker's decision to make on its own initiative.
 */
export const ZONE_TOOL_MATRIX: Record<string, readonly AgentRole[] | '*'> = {
  // A working artifact lands in the task's own depot namespace, so any role may save one.
  save_depot_artifact: '*',
  request_human_screen_assist: ['MAYOR', 'MINISTRY_DIRECTOR', 'ZONE_MANAGER'],
  // Registering a long-running job is ordinary zone work.
  register_async_job: '*',
  upsert_life_concierge_item: ['MAYOR', 'ZONE_MANAGER', 'CURATOR'],
  report_sensor_event: ['SENTINEL'],
  propose_adapter: ['WORKER_NPC', 'ZONE_MANAGER', 'MAYOR'],
  build_trial: ['WORKER_NPC', 'ZONE_MANAGER', 'MAYOR'],
  run_acceptance: ['WORKER_NPC', 'ZONE_MANAGER', 'MAYOR', 'AUDITOR_MECHANIC'],
  get_goal_readiness: ['MAYOR', 'MINISTRY_DIRECTOR', 'ZONE_MANAGER', 'WORKER_NPC', 'NEXUS_CONDUCTOR'],
  get_handover_status: ['MAYOR', 'MINISTRY_DIRECTOR', 'ZONE_MANAGER', 'WORKER_NPC'],
  request_wait_recheck: ['MAYOR', 'MINISTRY_DIRECTOR', 'ZONE_MANAGER', 'WORKER_NPC'],
};

/**
 * Decides whether `role` may call `toolName`.
 *
 * Unknown tools are allowed through: they are dynamic zone business tools that the zone
 * manifest declared, and the zone's own lease is the gate for those.
 */
export function canCallTool(role: AgentRole, toolName: string): boolean {
  if ((UNIVERSAL_TOOLS as readonly string[]).includes(toolName)) return true;

  const zoneRule = ZONE_TOOL_MATRIX[toolName];
  if (zoneRule !== undefined) {
    if (zoneRule === '*') return true;
    return zoneRule.includes(role);
  }

  const managementRule = MANAGEMENT_MATRIX[toolName];
  if (managementRule !== undefined) {
    if (managementRule === '*') return MANAGEMENT_ROLE_UNIVERSE.includes(role);
    return managementRule.includes(role);
  }

  // Dynamic zone tool: permitted, gated by the zone lease instead.
  return true;
}

/** Tools visible to a role, for building the request manifest. */
export function toolsForRole(role: AgentRole, allToolNames: readonly string[]): string[] {
  return allToolNames.filter((name) => canCallTool(role, name));
}
