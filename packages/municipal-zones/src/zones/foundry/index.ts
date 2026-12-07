import {
  ZoneManifestSchema,
  ZoneUiSchema,
  type MunicipalZonePlugin,
} from '@ai-town/shared-types';

export const foundryZone: MunicipalZonePlugin = {
  zoneId: 'zone.foundry',
  displayName: '造区母机坊 · Foundry',
  gridX: 4,
  gridZ: 0,
  manifest: ZoneManifestSchema.parse({
    zone_id: 'zone.foundry',
    display_name: '造区母机坊 · Foundry',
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
      silhouette: 'foundry',
      accent_hex: '#fb923c',
      height_units: 4,
    },
    widgets: [
      {
        id: 'foundry-kpis',
        kind: 'kpi_stat_cards',
        title: 'pi 编程手造区工坊 & 5 轮冒烟自愈',
        data_source: '/api/tasks',
        config: { codingDriver: 'pi', maxSmokeRounds: 5 },
      },
      {
        id: 'foundry-code-stream',
        kind: 'cyber_flow_monitor',
        title: '0/1 赛博源码瀑布流（SecretScrubber 脱敏）',
        data_source: '/api/telemetry/activations',
        config: { lane: 'CODE_FLOW' },
      },
      {
        id: 'foundry-actions',
        kind: 'quick_action_buttons',
        title: '许愿造区 & GitHub 一键收编',
        config: {
          actions: [
            { id: 'wish-zone', label: '自然语言许愿造区', endpoint: '/api/foundry/wish' },
            { id: 'import-repo', label: '粘贴仓库收编', endpoint: '/api/foundry/import-repo' },
          ],
        },
      },
    ],
  }),
  tools: [
    {
      name: 'foundry_wish_zone',
      description: 'Queue a 500K-token Foundry build task to scout, scaffold, validate, and hot-mount a new zone.',
      inputSchema: {
        type: 'object',
        properties: {
          wishText: { type: 'string' },
          displayName: { type: 'string' },
          targetZoneSlug: { type: 'string' },
        },
        required: ['wishText'],
      },
    },
    {
      name: 'foundry_import_repo',
      description: 'Import an external GitHub repository using peel-and-wrap / lightweight-rewrite / contract-bridge.',
      inputSchema: {
        type: 'object',
        properties: {
          repoUrl: { type: 'string' },
          branch: { type: 'string' },
          strategyHint: { type: 'string', enum: ['PEEL_AND_WRAP', 'REWRITE', 'BRIDGE'] },
        },
        required: ['repoUrl'],
      },
    },
  ],
};
