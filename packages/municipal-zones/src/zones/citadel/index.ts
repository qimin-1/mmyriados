import {
  ZoneManifestSchema,
  ZoneUiSchema,
  type MunicipalZonePlugin,
} from '@ai-town/shared-types';

export const citadelZone: MunicipalZonePlugin = {
  zoneId: 'zone.citadel',
  displayName: '市政总署 · Citadel',
  gridX: 0,
  gridZ: 0,
  manifest: ZoneManifestSchema.parse({
    zone_id: 'zone.citadel',
    display_name: '市政总署 · Citadel',
    category: 'MUNICIPAL',
    adapter_type: 'INTERNAL',
    lifecycle_mode: 'ALWAYS_ON',
    max_action_slots: 4,
    lease_ttl_sec: 180,
    idle_sleep_sec: 600,
    has_gui_screen: false,
    allowed_secret_aliases: [],
  }),
  uiSchema: ZoneUiSchema.parse({
    schema_version: '1.0',
    building_style: {
      silhouette: 'citadel',
      accent_hex: '#38bdf8',
      height_units: 5,
    },
    widgets: [
      {
        id: 'citadel-kpis',
        kind: 'kpi_stat_cards',
        title: '全镇总览与战略态势',
        data_source: '/api/telemetry/overview',
        config: { metrics: ['awakeZones', 'activeAgents', 'pendingApprovals'] },
      },
      {
        id: 'citadel-horizon',
        kind: 'cyber_flow_monitor',
        title: 'H1/H2/H3 三视野滚动战略沙盘 & 圆桌作战室',
        data_source: '/api/tasks',
        config: { maxRounds: 3, horizons: ['H1', 'H2', 'H3'] },
      },
      {
        id: 'citadel-concierge',
        kind: 'artifact_preview_grid',
        title: '主人生活代办与农历/公历日历提醒',
        data_source: '/api/concierge',
        config: { supportsLunar: true },
      },
      {
        id: 'citadel-actions',
        kind: 'quick_action_buttons',
        title: '市政指令台',
        config: {
          actions: [
            { id: 'recall-all', label: '全员归位', endpoint: '/api/agents' },
            { id: 'open-concierge', label: '新增生活代办', endpoint: '/api/concierge' },
          ],
        },
      },
    ],
  }),
  tools: [
    {
      name: 'update_town_config',
      description: 'Update a global runtime configuration key in system_configs (MAYOR only).',
      inputSchema: {
        type: 'object',
        properties: {
          configKey: { type: 'string' },
          configValue: {},
        },
        required: ['configKey', 'configValue'],
      },
    },
    {
      name: 'open_war_room',
      description: 'Open a multi-manager War Room roundtable session (max 3 rounds).',
      inputSchema: {
        type: 'object',
        properties: {
          topic: { type: 'string' },
          participantIds: { type: 'array', items: { type: 'string' } },
          campaignId: { type: 'string' },
        },
        required: ['topic', 'participantIds'],
      },
    },
    {
      name: 'upsert_life_concierge_item',
      description: 'Create or update a Solar/Lunar calendar reminder or errand for the owner.',
      inputSchema: {
        type: 'object',
        properties: {
          title: { type: 'string' },
          category: { type: 'string' },
          calendarType: { type: 'string', enum: ['SOLAR', 'LUNAR'] },
          recurrenceRule: { type: 'string', enum: ['ONCE', 'YEARLY', 'MONTHLY'] },
          lunarMonth: { type: 'number' },
          lunarDay: { type: 'number' },
          solarDate: { type: 'string' },
        },
        required: ['title', 'category', 'calendarType'],
      },
    },
  ],
};
