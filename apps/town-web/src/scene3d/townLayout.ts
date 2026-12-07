import type { OrbEventType, TownAgent, TownZone } from '../types/town';

export const ORB_COLORS: Record<OrbEventType, string> = {
  TOOL_CALL: '#38bdf8',
  INSPECTION: '#22d3ee',
  PLAYBOOK: '#facc15',
  DEPOT: '#c084fc',
  PERCEPTION: '#fb923c',
};

export const ORB_LABELS: Record<OrbEventType, string> = {
  TOOL_CALL: '工具调用',
  INSPECTION: '主管验货',
  PLAYBOOK: '经验传授',
  DEPOT: '驿站传物',
  PERCEPTION: '感知上报',
};

function makeDefaultZone(
  zone_id: string,
  display_name: string,
  grid_x: number,
  grid_z: number,
  silhouette: 'citadel' | 'radar' | 'archive' | 'library' | 'vault' | 'depot' | 'foundry' | 'spire' | 'nexus' | 'module',
  accent_hex: string,
  height_units: number,
  category: TownZone['category'] = 'MUNICIPAL',
  adapter_type: TownZone['adapter_type'] = 'INTERNAL',
  has_gui_screen = false,
): TownZone {
  return {
    zone_id,
    display_name,
    category,
    adapter_type,
    lifecycle_mode: 'ALWAYS_ON',
    runtime_status: 'ONLINE',
    max_action_slots: 2,
    lease_ttl_sec: 180,
    idle_sleep_sec: 600,
    has_gui_screen,
    grid_x,
    grid_z,
    manifest_json: {
      zone_id,
      display_name,
      category,
      adapter_type,
      lifecycle_mode: 'ALWAYS_ON',
      max_action_slots: 2,
      lease_ttl_sec: 180,
      idle_sleep_sec: 600,
      has_gui_screen,
      allowed_secret_aliases: [],
    },
    ui_schema_json: {
      schema_version: '1.0',
      building_style: { silhouette, accent_hex, height_units },
      widgets: [
        { id: `${zone_id}-kpi`, kind: 'kpi_stat_cards', title: `${display_name} 核心指标`, config: {} },
        { id: `${zone_id}-slots`, kind: 'slot_and_timer_bar', title: '工位租约与计时', config: {} },
      ],
    },
  };
}

export const DEFAULT_ZONES: TownZone[] = [
  makeDefaultZone('zone.citadel', '市政总署 · Citadel', 0, 0, 'citadel', '#38bdf8', 6.2),
  makeDefaultZone('zone.depot', '物流驿站 · Depot', 4, 2, 'depot', '#c084fc', 3.4),
  makeDefaultZone('zone.vault', '能源金库 · Vault', -5, -10, 'vault', '#f59e0b', 5.0),
  makeDefaultZone('zone.library', '经验星云馆 · Library', 0, -11, 'library', '#facc15', 4.6),
  makeDefaultZone('zone.archives', '五级档案馆 · Archives', 6, -10, 'archive', '#22d3ee', 5.2),
  makeDefaultZone('zone.nexus', '因果道岔枢 · Nexus', -10, -7, 'nexus', '#a855f7', 4.5),
  makeDefaultZone('zone.perception', '万象声呐塔 · Perception', -12, 1, 'radar', '#fb923c', 5.5, 'MUNICIPAL', 'EDGE_NODE', true),
  makeDefaultZone('zone.concierge', '生活代办阁 · Concierge', -10, 7, 'spire', '#34d399', 3.8),
  makeDefaultZone('zone.foundry', '造区工坊 · Foundry', 11, -2, 'foundry', '#f43f5e', 5.0, 'DEV_TOOL', 'LOCAL_CLI_PTY'),
  makeDefaultZone('zone.skill_hub', '技能藏经阁 · SkillHub', 12, 4, 'spire', '#10b981', 4.8),
  makeDefaultZone('zone.audit_ops', '审计自愈局 · AuditOps', 8, 8, 'module', '#06b6d4', 3.6),
];

export const DEFAULT_AGENTS: TownAgent[] = [
  { agent_id: 'agent.mayor', display_name: '镇长 · Mayor', role: 'MAYOR', home_zone_id: 'zone.citadel', current_zone_id: 'zone.citadel', lifecycle_state: 'IDLE', routing_tag: 'tier:mayor' },
  { agent_id: 'agent.curator', display_name: '星云馆长 · Curator', role: 'CURATOR', home_zone_id: 'zone.library', current_zone_id: 'zone.library', lifecycle_state: 'IDLE', routing_tag: 'tier:workhorse' },
  { agent_id: 'agent.nexus', display_name: '织网调度师 · Nexus', role: 'NEXUS_CONDUCTOR', home_zone_id: 'zone.nexus', current_zone_id: 'zone.nexus', lifecycle_state: 'IDLE', routing_tag: 'tier:workhorse' },
  { agent_id: 'agent.sentinel', display_name: '声呐哨兵 · Sentinel', role: 'SENTINEL', home_zone_id: 'zone.perception', current_zone_id: 'zone.perception', lifecycle_state: 'IDLE', routing_tag: 'tier:fast' },
  { agent_id: 'agent.foundry_mgr', display_name: '工坊主理 · Forge', role: 'ZONE_MANAGER', home_zone_id: 'zone.foundry', current_zone_id: 'zone.foundry', lifecycle_state: 'IDLE', routing_tag: 'tier:coder' },
  { agent_id: 'agent.mechanic', display_name: '审计维修工 · Mechanic', role: 'AUDITOR_MECHANIC', home_zone_id: 'zone.audit_ops', current_zone_id: 'zone.audit_ops', lifecycle_state: 'IDLE', routing_tag: 'tier:workhorse' },
];

export function computeParabolicBridgeControlPoint(
  p0: [number, number, number],
  p2: [number, number, number],
): [number, number, number] {
  const d = Math.hypot(p2[0] - p0[0], p2[1] - p0[1], p2[2] - p0[2]);
  const archBoost = Math.min(18.0, Math.max(4.5, 0.38 * d));
  return [(p0[0] + p2[0]) / 2, Math.max(p0[1], p2[1]) + archBoost, (p0[2] + p2[2]) / 2];
}

export function evalQuadraticBezier(
  p0: [number, number, number],
  p1: [number, number, number],
  p2: [number, number, number],
  t: number,
): [number, number, number] {
  const inv = 1 - t;
  return [
    inv * inv * p0[0] + 2 * inv * t * p1[0] + t * t * p2[0],
    inv * inv * p0[1] + 2 * inv * t * p1[1] + t * t * p2[1],
    inv * inv * p0[2] + 2 * inv * t * p1[2] + t * t * p2[2],
  ];
}

export function getZoneWorldPos(zone: Pick<TownZone, 'grid_x' | 'grid_z'>): [number, number, number] {
  return [zone.grid_x, 0, zone.grid_z];
}

export function getAgentOffsetInZone(indexInZone: number): [number, number, number] {
  const angle = (indexInZone * 2.2) % (Math.PI * 2);
  const radius = 2.0 + Math.floor(indexInZone / 6) * 0.85;
  return [Math.cos(angle) * radius, 0, Math.sin(angle) * radius];
}
