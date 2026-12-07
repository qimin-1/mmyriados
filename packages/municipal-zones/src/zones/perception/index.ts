import {
  ZoneManifestSchema,
  ZoneUiSchema,
  type MunicipalZonePlugin,
} from '@ai-town/shared-types';

export const perceptionZone: MunicipalZonePlugin = {
  zoneId: 'zone.perception',
  displayName: '万象感知台 · Perception',
  gridX: -4,
  gridZ: 0,
  manifest: ZoneManifestSchema.parse({
    zone_id: 'zone.perception',
    display_name: '万象感知台 · Perception',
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
      silhouette: 'radar',
      accent_hex: '#22d3ee',
      height_units: 4,
    },
    widgets: [
      {
        id: 'perception-kpis',
        kind: 'kpi_stat_cards',
        title: '多端在线热态与 0-Token 规则拦截',
        data_source: '/api/telemetry/overview',
        config: { zeroTokenFilter: true },
      },
      {
        id: 'perception-stream',
        kind: 'cyber_flow_monitor',
        title: '端侧遥测与不可信传感器隔离流',
        data_source: '/api/telemetry/activations',
        config: { untrustedEnvelopeTag: 'UNTRUSTED_SENSOR_DATA' },
      },
      {
        id: 'perception-actions',
        kind: 'quick_action_buttons',
        title: '全镇气象广播控制',
        config: {
          actions: [{ id: 'refresh-digest', label: '刷新环境广播摘要', endpoint: '/api/telemetry/overview' }],
        },
      },
    ],
  }),
  tools: [
    {
      name: 'inspect_perception_hot_states',
      description: 'Read latest online status and telemetry metrics across registered edge devices.',
      inputSchema: {
        type: 'object',
        properties: {
          deviceType: { type: 'string' },
        },
      },
    },
    {
      name: 'emit_world_weather_digest',
      description: 'Summarize current ambient town perception state within the 800-token digest cap.',
      inputSchema: {
        type: 'object',
        properties: {
          includeOffline: { type: 'boolean' },
        },
      },
    },
  ],
};
