import {
  ZoneManifestSchema,
  ZoneUiSchema,
  type MunicipalZonePlugin,
} from '@ai-town/shared-types';

export const archivesZone: MunicipalZonePlugin = {
  zoneId: 'zone.archives',
  displayName: '五级档案馆 · Archives',
  gridX: 2,
  gridZ: 4,
  manifest: ZoneManifestSchema.parse({
    zone_id: 'zone.archives',
    display_name: '五级档案馆 · Archives',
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
      silhouette: 'archive',
      accent_hex: '#fbbf24',
      height_units: 4,
    },
    widgets: [
      {
        id: 'archives-kpis',
        kind: 'kpi_stat_cards',
        title: '防篡改宗卷库概况',
        data_source: '/api/archives/tree',
        config: { immutableAppendOnly: true, levels: 5 },
      },
      {
        id: 'archives-tree-grid',
        kind: 'artifact_preview_grid',
        title: '五级可下钻档案树（部委 → 区域 → 户籍/年月 → 案卷 → 底单）',
        data_source: '/api/archives/tree',
        config: { treeDrilldown: true },
      },
    ],
  }),
  tools: [
    {
      name: 'browse_archive_tree',
      description: 'Drill down the 5-level Chinese dossier tree and inspect immutable archive_events.',
      inputSchema: {
        type: 'object',
        properties: {
          parentId: { type: 'string' },
        },
      },
    },
    {
      name: 'append_archive_event',
      description: 'Append an immutable event record and link it into the 5-level dossier tree.',
      inputSchema: {
        type: 'object',
        properties: {
          eventCategory: { type: 'string' },
          sourceId: { type: 'string' },
          summaryText: { type: 'string' },
          payload: { type: 'object' },
        },
        required: ['eventCategory', 'sourceId', 'summaryText'],
      },
    },
    {
      name: 'approve_or_reject_task',
      description: 'Decide a VERIFY_PENDING task using a signed evidence_ref (HMAC verified in code).',
      inputSchema: {
        type: 'object',
        properties: {
          taskId: { type: 'string' },
          decision: { type: 'string', enum: ['APPROVE', 'REJECT'] },
          evidenceRef: { type: 'string' },
          reason: { type: 'string' },
        },
        required: ['taskId', 'decision', 'evidenceRef'],
      },
    },
  ],
};
