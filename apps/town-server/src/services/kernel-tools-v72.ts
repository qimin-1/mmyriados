import type { ToolDefinition } from '@ai-town/model-router';

/** V7.2 Ch. 17.3 meta-tool declarations extending `KERNEL_TOOL_DEFINITIONS`. */
export const V72_KERNEL_TOOL_DEFINITIONS: ToolDefinition[] = [
  {
    type: 'function',
    function: {
      name: 'update_agent_schedule',
      description: 'Update an agent schedule (cron/wakeReason/enabled/nextRunAt/perRunTokenBudget).',
      parameters: {
        type: 'object',
        properties: {
          scheduleId: { type: 'string' },
          diff: { type: 'object', description: 'Fields to patch on the schedule.' },
        },
        required: ['scheduleId', 'diff'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'request_reserve_quota',
      description: 'Submit a reserve token quota request for a task with reason and amount.',
      parameters: {
        type: 'object',
        properties: {
          taskId: { type: 'string' },
          amount: { type: 'number' },
          reason: { type: 'string' },
        },
        required: ['taskId', 'amount', 'reason'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'open_war_room',
      description: 'Open a multi-participant war-room deliberation session for a topic.',
      parameters: {
        type: 'object',
        properties: {
          topic: { type: 'string' },
          participants: { type: 'array', items: { type: 'string' } },
          campaignId: { type: 'string' },
        },
        required: ['topic', 'participants'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'spawn_tidal_clones',
      description: 'Spawn ephemeral tidal worker clones from a template worker for parallel shards.',
      parameters: {
        type: 'object',
        properties: {
          templateId: { type: 'string' },
          shards: { type: 'array', items: { type: 'string' } },
        },
        required: ['templateId', 'shards'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'update_strategic_horizon',
      description: 'Update strategic horizon H1/H2/H3 plan within permitted scope.',
      parameters: {
        type: 'object',
        properties: {
          scope: { type: 'string' },
          plan: { type: 'object' },
        },
        required: ['scope', 'plan'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'request_capability',
      description: 'Reuse an existing capability or register a foundry capability build wish for an intake.',
      parameters: {
        type: 'object',
        properties: {
          intakeId: { type: 'string' },
          requirements: { type: 'object' },
        },
        required: ['intakeId', 'requirements'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'list_capability_waiters',
      description: 'List capability waiters linked to a service intake or shared build.',
      parameters: {
        type: 'object',
        properties: { intakeId: { type: 'string' } },
        required: ['intakeId'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'update_town_config',
      description: 'Propose or apply a town configuration update within policy constraints (Mayor only).',
      parameters: {
        type: 'object',
        properties: {
          diff: { type: 'object' },
          previewDigest: { type: 'string' },
        },
        required: ['diff', 'previewDigest'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'report_sensor_event',
      description: 'Record a structured perception or sensor event (Sentinel exclusive).',
      parameters: {
        type: 'object',
        properties: {
          eventRef: { type: 'string' },
          category: { type: 'string' },
          summary: { type: 'string' },
        },
        required: ['eventRef'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'submit_playbook',
      description: 'Submit a playbook curation candidate for review (Curator exclusive).',
      parameters: {
        type: 'object',
        properties: {
          candidate: { type: 'object' },
        },
        required: ['candidate'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'propose_skill',
      description: 'Propose a staged skill version candidate from a source ref (Skill Hunter exclusive).',
      parameters: {
        type: 'object',
        properties: {
          sourceRef: { type: 'string' },
          skillId: { type: 'string' },
        },
        required: ['sourceRef'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'preview_dependency_change',
      description: 'Stage/preview a dependency graph change plan (Nexus Conductor exclusive).',
      parameters: {
        type: 'object',
        properties: {
          diff: { type: 'object' },
        },
        required: ['diff'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'request_maintenance',
      description: 'Record a maintenance remediation action on an incident (Auditor Mechanic exclusive).',
      parameters: {
        type: 'object',
        properties: {
          incidentId: { type: 'string' },
          actionId: { type: 'string' },
        },
        required: ['incidentId', 'actionId'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'propose_adapter',
      description: 'Record an adapter proposal artifact for a foundry build (no publish rights).',
      parameters: {
        type: 'object',
        properties: {
          zoneId: { type: 'string' },
          spec: { type: 'object' },
          buildId: { type: 'string' },
        },
        required: ['zoneId', 'spec'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'build_trial',
      description: 'Advance a foundry build into trial/verification status and record build report.',
      parameters: {
        type: 'object',
        properties: {
          buildId: { type: 'string' },
          recipe: { type: 'object' },
        },
        required: ['buildId'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'run_acceptance',
      description: 'Record a staged release acceptance verification report (no owner activation).',
      parameters: {
        type: 'object',
        properties: {
          releaseId: { type: 'string' },
          checks: { type: 'object' },
        },
        required: ['releaseId'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'get_goal_readiness',
      description: 'Read campaign goal readiness facts and current blockers.',
      parameters: {
        type: 'object',
        properties: { campaignId: { type: 'string' } },
        required: ['campaignId'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'get_handover_status',
      description: 'Read handover receipt facts for a business key.',
      parameters: {
        type: 'object',
        properties: { businessKey: { type: 'string' } },
        required: ['businessKey'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'request_wait_recheck',
      description: 'Request deterministic service recheck of a due_actions wait record.',
      parameters: {
        type: 'object',
        properties: { waitId: { type: 'string' } },
        required: ['waitId'],
      },
    },
  },
];
