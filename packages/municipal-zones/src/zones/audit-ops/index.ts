import {
  ZoneManifestSchema,
  ZoneUiSchema,
  type MunicipalZonePlugin,
} from '@ai-town/shared-types';

export const auditOpsZone: MunicipalZonePlugin = {
  zoneId: 'zone.audit_ops',
  displayName: '审计运维司 · Audit Ops',
  gridX: 4,
  gridZ: 3,
  manifest: ZoneManifestSchema.parse({
    zone_id: 'zone.audit_ops',
    display_name: '审计运维司 · Audit Ops',
    category: 'MUNICIPAL',
    adapter_type: 'INTERNAL',
    lifecycle_mode: 'ALWAYS_ON',
    max_action_slots: 2,
    lease_ttl_sec: 180,
    idle_sleep_sec: 600,
    has_gui_screen: false,
    allowed_secret_aliases: [],
  }),
  uiSchema: ZoneUiSchema.parse({
    schema_version: '1.0',
    building_style: {
      silhouette: 'spire',
      accent_hex: '#f43f5e',
      height_units: 4,
    },
    widgets: [
      {
        id: 'audit-kpis',
        kind: 'kpi_stat_cards',
        title: '四级自愈状态与 04:00 每日清扫指标',
        data_source: '/api/telemetry/overview',
        config: { retentionDays: 7, dailyCron: '0 4 * * *' },
      },
      {
        id: 'audit-stream',
        kind: 'cyber_flow_monitor',
        title: 'L1-L4 故障隔离流与提示词进化审计',
        data_source: '/api/telemetry/activations',
        config: { l1MaxRetries: 3, maxReworks: 3 },
      },
      {
        id: 'audit-timers',
        kind: 'slot_and_timer_bar',
        title: '定时巡检排班与空转退避监控',
        data_source: '/api/schedules',
        config: { noopBackoffStreak: 3 },
      },
    ],
  }),
  tools: [
    {
      name: 'run_daily_audit_cleanup',
      description: 'Clean finished event_queue (DONE/DEAD_LETTER) and released zone_leases older than 7 days.',
      inputSchema: {
        type: 'object',
        properties: {
          retentionDays: { type: 'number', default: 7 },
        },
      },
    },
    {
      name: 'inspect_terminal_tail',
      description: 'Read read-only terminal tail output from a zone runtime for L2/manager verification.',
      inputSchema: {
        type: 'object',
        properties: {
          zoneId: { type: 'string' },
          taskId: { type: 'string' },
          lines: { type: 'number' },
        },
        required: ['zoneId'],
      },
    },
    {
      name: 'inspect_state_probe',
      description: 'Read-only state probe: sample a live process\'s observable state for HMAC evidence.',
      inputSchema: {
        type: 'object',
        properties: {
          zoneId: { type: 'string' },
          taskId: { type: 'string' },
          probeKey: { type: 'string' },
        },
        required: ['zoneId', 'probeKey'],
      },
    },
    {
      name: 'inspect_workspace_diff',
      description: 'Read-only workspace diff: what the task actually changed, as HMAC evidence.',
      inputSchema: {
        type: 'object',
        properties: {
          zoneId: { type: 'string' },
          taskId: { type: 'string' },
          maxLines: { type: 'number' },
        },
        required: ['zoneId'],
      },
    },
  ],
};
