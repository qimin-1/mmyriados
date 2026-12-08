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
    {
      name: 'connect_zone',
      description: 'Acquire an exclusive interaction slot in a target zone; queues at the door when full.',
      inputSchema: {
        type: 'object',
        properties: {
          zoneId: { type: 'string' },
          taskId: { type: 'string' },
          plane: { type: 'string', enum: ['ACTION', 'INSPECTION'] },
        },
        required: ['zoneId'],
      },
    },
    {
      name: 'disconnect_zone',
      description: 'Release the held zone slot; the queued agent at the door is woken in the same transaction.',
      inputSchema: {
        type: 'object',
        properties: {
          zoneId: { type: 'string' },
          taskId: { type: 'string' },
        },
        required: ['zoneId'],
      },
    },
    {
      name: 'peek_town_context',
      description: 'Read the current town digest: zones, agents, active leases, pending approvals.',
      inputSchema: {
        type: 'object',
        properties: {
          maxAgents: { type: 'number' },
          includeLeases: { type: 'boolean' },
        },
      },
    },
    {
      name: 'send_agent_message',
      description: 'Send a durable message to another agent\'s mailbox; it is read on their next wake.',
      inputSchema: {
        type: 'object',
        properties: {
          targetAgentId: { type: 'string' },
          content: { type: 'string' },
          urgent: { type: 'boolean' },
        },
        required: ['targetAgentId', 'content'],
      },
    },
    {
      name: 'dispatch_task',
      description: 'Create a task and dispatch it to a target zone (management only).',
      inputSchema: {
        type: 'object',
        properties: {
          title: { type: 'string' },
          targetZoneId: { type: 'string' },
          assignedAgentId: { type: 'string' },
          objectiveSpec: { type: 'object' },
          virtualTokenLimit: { type: 'number' },
          priority: { type: 'number' },
        },
        required: ['title', 'targetZoneId'],
      },
    },
    {
      name: 'create_agent_schedule',
      description: 'Set a one-shot or repeating wakeup for yourself or a subordinate (30m/5m floor, 10 per zone).',
      inputSchema: {
        type: 'object',
        properties: {
          targetAgentId: { type: 'string' },
          zoneId: { type: 'string' },
          scheduleKind: { type: 'string', enum: ['AI_SELF_TIMER', 'USER_CUSTOM'] },
          triggerMode: { type: 'string', enum: ['DELAY_ONCE', 'CRON_REPEAT'] },
          cronExpr: { type: 'string' },
          delayMinutes: { type: 'number' },
          wakeReason: { type: 'string' },
          maxRuns: { type: 'number' },
        },
        required: ['targetAgentId', 'zoneId', 'triggerMode', 'wakeReason'],
      },
    },
    {
      name: 'update_agent_schedule',
      description: 'Modify an existing schedule\'s timing, budget or enabled flag.',
      inputSchema: {
        type: 'object',
        properties: {
          scheduleId: { type: 'string' },
          cronExpr: { type: 'string' },
          delayMinutes: { type: 'number' },
          perRunTokenBudget: { type: 'number' },
          enabled: { type: 'boolean' },
        },
        required: ['scheduleId'],
      },
    },
    {
      name: 'cancel_agent_schedule',
      description: 'Cancel a schedule permanently.',
      inputSchema: {
        type: 'object',
        properties: {
          scheduleId: { type: 'string' },
        },
        required: ['scheduleId'],
      },
    },
    {
      name: 'list_my_schedules',
      description: 'List schedules you created or that target you.',
      inputSchema: {
        type: 'object',
        properties: {
          includeDisabled: { type: 'boolean' },
        },
      },
    },
    {
      name: 'spawn_tidal_clones',
      description: 'Spawn temporary clones of an agent for a campaign (10-at-a-time ceiling).',
      inputSchema: {
        type: 'object',
        properties: {
          templateAgentId: { type: 'string' },
          count: { type: 'number' },
          targetZoneId: { type: 'string' },
          taskId: { type: 'string' },
        },
        required: ['templateAgentId', 'count'],
      },
    },
    {
      name: 'update_strategic_horizon',
      description: 'Roll or promote the H1/H2/H3 strategic sandbox for a scope.',
      inputSchema: {
        type: 'object',
        properties: {
          scopeType: { type: 'string', enum: ['GLOBAL_TOWN', 'MINISTRY', 'ZONE'] },
          scopeId: { type: 'string' },
          ownerAgentId: { type: 'string' },
          h1Current: { type: 'object' },
          h2NextReady: { type: 'object' },
          h3LongTerm: { type: 'object' },
          lastScoutBrief: { type: 'string' },
        },
        required: ['scopeType', 'scopeId', 'ownerAgentId'],
      },
    },
    {
      name: 'read_campaign_blackboard',
      description:
        'Read the shared campaign blackboard so cross-zone agents work from one set of facts.',
      inputSchema: {
        type: 'object',
        properties: {
          campaignId: { type: 'string' },
          entryKey: { type: 'string' },
        },
        required: ['campaignId'],
      },
    },
    {
      name: 'write_campaign_blackboard',
      description: 'Write one keyed fact onto the shared campaign blackboard.',
      inputSchema: {
        type: 'object',
        properties: {
          campaignId: { type: 'string' },
          entryKey: { type: 'string' },
          content: { type: 'object' },
        },
        required: ['campaignId', 'entryKey', 'content'],
      },
    },
  ],
};
