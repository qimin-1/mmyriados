import {
  ZoneManifestSchema,
  ZoneUiSchema,
  type MunicipalZonePlugin,
} from '@ai-town/shared-types';

export const nexusZone: MunicipalZonePlugin = {
  zoneId: 'zone.nexus',
  displayName: '因果织网核 · Nexus',
  gridX: 0,
  gridZ: -2,
  manifest: ZoneManifestSchema.parse({
    zone_id: 'zone.nexus',
    display_name: '因果织网核 · Nexus',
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
      silhouette: 'nexus',
      accent_hex: '#06b6d4',
      height_units: 3,
    },
    widgets: [
      {
        id: 'nexus-kpis',
        kind: 'kpi_stat_cards',
        title: '四维因果图谱规模',
        data_source: '/api/nexus/graph',
        config: { dimensions: ['INFRA', 'WORKFLOW', 'LIFE_EVENT', 'GOAL_OUTCOME'] },
      },
      {
        id: 'nexus-flow',
        kind: 'cyber_flow_monitor',
        title: '实况流量嗅探与级联验活铁道图',
        data_source: '/api/nexus/graph',
        config: { highlightObservedTraffic: true },
      },
      {
        id: 'nexus-actions',
        kind: 'quick_action_buttons',
        title: '爆炸半径与级联切换',
        config: {
          actions: [
            { id: 'preview-blast', label: '预演爆炸半径', endpoint: '/api/nexus/preview-blast' },
            { id: 'cascade-sync', label: '级联同步验活', endpoint: '/api/nexus/cascade-switch' },
          ],
        },
      },
    ],
  }),
  tools: [
    {
      name: 'preview_nexus_blast_radius',
      description: 'Compute downstream BFS blast radius across all 4 causal dimensions.',
      inputSchema: {
        type: 'object',
        properties: {
          nodeId: { type: 'string' },
          maxDepth: { type: 'number' },
        },
        required: ['nodeId'],
      },
    },
    {
      name: 'cascade_nexus_sync',
      description: 'Cascade config/endpoint/secret changes downstream and verify health.',
      inputSchema: {
        type: 'object',
        properties: {
          nodeId: { type: 'string' },
          endpointUrl: { type: 'string' },
          secretAlias: { type: 'string' },
        },
        required: ['nodeId'],
      },
    },
  ],
};
