import {
  ZoneManifestSchema,
  ZoneUiSchema,
  type MunicipalZonePlugin,
} from '@ai-town/shared-types';

export const libraryZone: MunicipalZonePlugin = {
  zoneId: 'zone.library',
  displayName: '经验图书馆 · Library',
  gridX: -2,
  gridZ: 4,
  manifest: ZoneManifestSchema.parse({
    zone_id: 'zone.library',
    display_name: '经验图书馆 · Library',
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
      silhouette: 'library',
      accent_hex: '#a78bfa',
      height_units: 4,
    },
    widgets: [
      {
        id: 'library-kpis',
        kind: 'kpi_stat_cards',
        title: '避坑经验卡 & 公共知识库',
        data_source: '/api/library/playbooks',
        config: { maxCardTokens: 180, topKInject: 6 },
      },
      {
        id: 'library-nebula',
        kind: 'artifact_preview_grid',
        title: 'PlaybookSanitizer 消毒经验星云卡片',
        data_source: '/api/library/playbooks',
        config: { showIronLaws: true },
      },
      {
        id: 'library-actions',
        kind: 'quick_action_buttons',
        title: '知识整编与上传',
        config: {
          actions: [
            { id: 'add-playbook', label: '录入经验卡', endpoint: '/api/library/playbooks' },
            { id: 'upload-doc', label: '上传公共文档', endpoint: '/api/library/docs/upload' },
          ],
        },
      },
    ],
  }),
  tools: [
    {
      name: 'ingest_experience_candidate',
      description: 'Sanitize and store a pitfall playbook card (<= 180 tokens) into experience_playbooks.',
      inputSchema: {
        type: 'object',
        properties: {
          scopeZoneId: { type: 'string' },
          whenScenario: { type: 'string' },
          pitfallWarning: { type: 'string' },
          provenSolution: { type: 'string' },
          isPinnedIronLaw: { type: 'boolean' },
        },
        required: ['scopeZoneId', 'whenScenario', 'pitfallWarning', 'provenSolution'],
      },
    },
    {
      name: 'select_pre_task_playbooks',
      description: 'Select top-6 sanitized experience playbooks (iron laws prioritized) before task dispatch.',
      inputSchema: {
        type: 'object',
        properties: {
          scopeZoneId: { type: 'string' },
          queryText: { type: 'string' },
          topK: { type: 'number' },
        },
        required: ['scopeZoneId', 'queryText'],
      },
    },
    {
      name: 'core_memory_append',
      description: 'Append to a labeled core memory block; flushed at step end, never mid-turn.',
      inputSchema: {
        type: 'object',
        properties: {
          agentId: { type: 'string' },
          blockLabel: { type: 'string' },
          text: { type: 'string' },
        },
        required: ['blockLabel', 'text'],
      },
    },
    {
      name: 'core_memory_replace',
      description: 'Replace a labeled core memory block\'s full content (deferred to step end).',
      inputSchema: {
        type: 'object',
        properties: {
          agentId: { type: 'string' },
          blockLabel: { type: 'string' },
          content: { type: 'string' },
        },
        required: ['blockLabel', 'content'],
      },
    },
  ],
};
