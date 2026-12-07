import {
  ZoneManifestSchema,
  ZoneUiSchema,
  type MunicipalZonePlugin,
} from '@ai-town/shared-types';

export const vaultZone: MunicipalZonePlugin = {
  zoneId: 'zone.vault',
  displayName: '密匙算力库 · Vault',
  gridX: 0,
  gridZ: 6,
  manifest: ZoneManifestSchema.parse({
    zone_id: 'zone.vault',
    display_name: '密匙算力库 · Vault',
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
      silhouette: 'vault',
      accent_hex: '#10b981',
      height_units: 5,
    },
    widgets: [
      {
        id: 'vault-kpis',
        kind: 'kpi_stat_cards',
        title: '四色虚拟水表 & 模型池健康度',
        data_source: '/api/quota/ledgers',
        config: { zeroPlaintext: true },
      },
      {
        id: 'vault-meter',
        kind: 'slot_and_timer_bar',
        title: '5 分钟急停熔断与 20% 总管机动备用金水位',
        data_source: '/api/quota/ledgers',
        config: { burst5minLimit: 1500000 },
      },
      {
        id: 'vault-matrix',
        kind: 'cyber_flow_monitor',
        title: 'Endpoint / Model 路由矩阵 & 思考保真开关',
        data_source: '/api/models',
        config: { showThinkingProfile: true },
      },
      {
        id: 'vault-actions',
        kind: 'quick_action_buttons',
        title: '保险柜与水表操作',
        config: {
          actions: [
            { id: 'add-secret', label: '录入盲填密钥', endpoint: '/api/vault/secrets' },
            { id: 'topup-quota', label: '额度加注', endpoint: '/api/quota/topup' },
          ],
        },
      },
    ],
  }),
  tools: [
    {
      name: 'grant_reserve_quota',
      description: 'Grant emergency reserve quota to resume a SUSPENDED_QUOTA task (max 2 per task).',
      inputSchema: {
        type: 'object',
        properties: {
          scopeType: { type: 'string' },
          scopeId: { type: 'string' },
          topupTokens: { type: 'number' },
        },
        required: ['scopeType', 'scopeId', 'topupTokens'],
      },
    },
    {
      name: 'probe_api_model',
      description: 'Run tool-calling capability and latency probe on a registered api_models entry.',
      inputSchema: {
        type: 'object',
        properties: {
          modelId: { type: 'string' },
        },
        required: ['modelId'],
      },
    },
  ],
};
