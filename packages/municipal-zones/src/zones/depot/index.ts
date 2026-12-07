import {
  ZoneManifestSchema,
  ZoneUiSchema,
  type MunicipalZonePlugin,
} from '@ai-town/shared-types';

export const depotZone: MunicipalZonePlugin = {
  zoneId: 'zone.depot',
  displayName: '物流驿站 · Depot',
  gridX: 2,
  gridZ: -1,
  manifest: ZoneManifestSchema.parse({
    zone_id: 'zone.depot',
    display_name: '物流驿站 · Depot',
    category: 'MUNICIPAL',
    adapter_type: 'INTERNAL',
    lifecycle_mode: 'ALWAYS_ON',
    max_action_slots: 3,
    lease_ttl_sec: 180,
    idle_sleep_sec: 600,
    has_gui_screen: false,
    allowed_secret_aliases: [],
  }),
  uiSchema: ZoneUiSchema.parse({
    schema_version: '1.0',
    building_style: {
      silhouette: 'depot',
      accent_hex: '#f59e0b',
      height_units: 3,
    },
    widgets: [
      {
        id: 'depot-kpis',
        kind: 'kpi_stat_cards',
        title: '内容寻址驿站存储水位',
        data_source: '/api/depot',
        config: { mode: '0444-readonly' },
      },
      {
        id: 'depot-artifacts',
        kind: 'artifact_preview_grid',
        title: 'SHA-256 只读文件货架',
        data_source: '/api/depot',
        config: { allowPinToggle: true },
      },
      {
        id: 'depot-actions',
        kind: 'quick_action_buttons',
        title: '空间管家操作',
        config: {
          actions: [{ id: 'cleanup-expired', label: '清理过期临时件', endpoint: '/api/depot/cleanup' }],
        },
      },
    ],
  }),
  tools: [
    {
      name: 'save_depot_artifact',
      description: 'Store an artifact into content-addressed read-only depot (chmod 0444).',
      inputSchema: {
        type: 'object',
        properties: {
          fileName: { type: 'string' },
          mimeType: { type: 'string' },
          contentBase64: { type: 'string' },
          isPinned: { type: 'boolean' },
        },
        required: ['fileName', 'mimeType', 'contentBase64'],
      },
    },
    {
      name: 'read_log_slice',
      description: 'Paginate or keyword-filter oversized tool outputs offloaded to zone.depot.',
      inputSchema: {
        type: 'object',
        properties: {
          callId: { type: 'string' },
          keyword: { type: 'string' },
          page: { type: 'number' },
          pageSize: { type: 'number' },
        },
        required: ['callId'],
      },
    },
  ],
};
