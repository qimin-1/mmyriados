import {
  ZoneManifestSchema,
  ZoneUiSchema,
  type MunicipalZonePlugin,
} from '@ai-town/shared-types';

export const skillHubZone: MunicipalZonePlugin = {
  zoneId: 'zone.skill_hub',
  displayName: '万象技能阁 · Skill Hub',
  gridX: 4,
  gridZ: -3,
  manifest: ZoneManifestSchema.parse({
    zone_id: 'zone.skill_hub',
    display_name: '万象技能阁 · Skill Hub',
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
      silhouette: 'module',
      accent_hex: '#818cf8',
      height_units: 4,
    },
    widgets: [
      {
        id: 'skillhub-kpis',
        kind: 'kpi_stat_cards',
        title: '技能藏经阁 & 投毒安检门状态',
        data_source: '/api/skills',
        config: { autoHuntCron: '0 */12 * * *' },
      },
      {
        id: 'skillhub-cards',
        kind: 'artifact_preview_grid',
        title: 'VERIFIED_SAFE 技能树与版本回退快照',
        data_source: '/api/skills',
        config: { showSecurityScanState: true },
      },
      {
        id: 'skillhub-actions',
        kind: 'quick_action_buttons',
        title: '技能入库与安检',
        config: {
          actions: [{ id: 'register-skill', label: '导入 SKILL.md', endpoint: '/api/skills' }],
        },
      },
    ],
  }),
  tools: [
    {
      name: 'borrow_skill',
      description: 'Load a VERIFIED_SAFE skill markdown into Slot 2 (SESSION_STATIC) for the active task.',
      inputSchema: {
        type: 'object',
        properties: {
          skillId: { type: 'string' },
        },
        required: ['skillId'],
      },
    },
    {
      name: 'quarantine_scan_skill',
      description: 'Scan an external SKILL.md through SkillSecurityScanner before activation.',
      inputSchema: {
        type: 'object',
        properties: {
          skillId: { type: 'string' },
          markdown: { type: 'string' },
        },
        required: ['skillId', 'markdown'],
      },
    },
  ],
};
