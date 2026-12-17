/**
 * Kernel tool declarations sent to the model.
 *
 * Split from the executor so the manifest can be inspected (and asserted in a
 * test) without importing the executor's runtime dependencies. Keep this list
 * small and stable: it is the prefix the upstream cache hashes.
 */
import type { ToolDefinition } from '@ai-town/model-router';
import { V72_KERNEL_TOOL_DEFINITIONS } from './kernel-tools-v72.js';

export const KERNEL_TOOL_DEFINITIONS: ToolDefinition[] = [
  {
    type: 'function',
    function: {
      name: 'peek_town_context',
      description: 'Read zones, agents and pending approvals.',
      parameters: { type: 'object', properties: {} },
    },
  },
  {
    type: 'function',
    function: {
      name: 'send_agent_message',
      description: 'Send a durable message to another agent.',
      parameters: {
        type: 'object',
        properties: {
          targetAgentId: { type: 'string' },
          content: { type: 'string' },
          urgent: { type: 'boolean' },
        },
        required: ['targetAgentId', 'content'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'core_memory_append',
      description: 'Append text to a labeled core memory block.',
      parameters: {
        type: 'object',
        properties: { blockLabel: { type: 'string' }, text: { type: 'string' } },
        required: ['blockLabel', 'text'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'borrow_skill',
      description: 'Borrow a VERIFIED_SAFE skill by id.',
      parameters: {
        type: 'object',
        properties: { skillId: { type: 'string' } },
        required: ['skillId'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'save_depot_artifact',
      description: 'Store an artifact into the read-only depot.',
      parameters: {
        type: 'object',
        properties: {
          fileName: { type: 'string' },
          mimeType: { type: 'string' },
          contentBase64: { type: 'string' },
        },
        required: ['fileName', 'mimeType', 'contentBase64'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'request_human_screen_assist',
      description: 'Suspend the task and ask the owner to operate the screen.',
      parameters: {
        type: 'object',
        properties: { reason: { type: 'string' } },
        required: ['reason'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'register_async_job',
      description:
        'Park the current task on a long-running background job and release the zone slot. ' +
        'You are woken by ZONE_JOB_FINISHED when the job reports back.',
      parameters: {
        type: 'object',
        properties: {
          jobRef: {
            type: 'string',
            description: 'Stable handle for the background job, echoed back on completion.',
          },
          note: { type: 'string', description: 'Optional short note for the wake-up context.' },
        },
        required: ['jobRef'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'dispatch_task',
      description: 'Create and queue a task in another zone (management).',
      parameters: {
        type: 'object',
        properties: {
          title: { type: 'string' },
          targetZoneId: { type: 'string' },
          assignedAgentId: { type: 'string' },
          objectiveSpec: { type: 'object' },
        },
        required: ['title', 'targetZoneId'],
      },
    },
  },
  /*
   * Zone-management tools, declared once for every zone.
   *
   * These five were only ever declared by the zone that happened to own their
   * handler: `connect_zone` / `disconnect_zone` by the citadel, the three `inspect_*`
   * probes by audit-ops, `approve_or_reject_task` by the archives. The manifest a
   * model sees is the kernel list plus its CURRENT zone's declarations, so an agent
   * working in any other zone could not see them at all — its role permitted the
   * call, the handler implemented it, and the schema was simply absent. The executor
   * log shows the consequence: a worker reporting `connect_zone failed` for a tool
   * it should have had.
   *
   * The schemas are copied verbatim from the zone declarations so the two cannot
   * drift; `tool-surface.test.ts` asserts the dispatcher has a handler for each.
   */
  {
    type: 'function',
    function: {
      name: 'connect_zone',
      description:
        'Acquire an exclusive interaction slot in a target zone; queues at the door when full.',
      parameters: {
        type: 'object',
        properties: {
          zoneId: { type: 'string' },
          taskId: { type: 'string' },
          plane: { type: 'string', enum: ['ACTION', 'INSPECTION'] },
        },
        required: ['zoneId'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'disconnect_zone',
      description:
        'Release the held zone slot; the queued agent at the door is woken in the same transaction.',
      parameters: {
        type: 'object',
        properties: {
          zoneId: { type: 'string' },
          taskId: { type: 'string' },
        },
        required: ['zoneId'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'inspect_workspace_diff',
      description: 'Read-only workspace diff: what the task actually changed, as HMAC evidence.',
      parameters: {
        type: 'object',
        properties: {
          zoneId: { type: 'string' },
          taskId: { type: 'string' },
          maxLines: { type: 'number' },
        },
        required: ['zoneId'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'inspect_state_probe',
      description: 'Read-only state probe of a zone workspace; returns signed inspection evidence.',
      parameters: {
        type: 'object',
        properties: {
          zoneId: { type: 'string' },
          taskId: { type: 'string' },
          probe: { type: 'string' },
        },
        required: ['zoneId'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'inspect_terminal_tail',
      description: 'Read-only tail of the last terminal run; used as inspection evidence.',
      parameters: {
        type: 'object',
        properties: {
          zoneId: { type: 'string' },
          taskId: { type: 'string' },
          maxLines: { type: 'number' },
        },
        required: ['zoneId'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'approve_or_reject_task',
      description:
        'Decide a VERIFY_PENDING task using a signed evidence_ref (HMAC verified in code).',
      parameters: {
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
  },
  {
    type: 'function',
    function: {
      name: 'browse_archive_tree',
      description: 'Browse the five-level archive tree.',
      parameters: { type: 'object', properties: { parentId: { type: 'string' } } },
    },
  },
  {
    type: 'function',
    function: {
      name: 'core_memory_replace',
      /*
       * Declared because the handler already existed: `core_memory_replace` had a
       * case in the dispatcher and an entry in the RBAC table, but no schema, so the
       * model never saw it and could only append.
       */
      description: 'Replace the whole text of a labeled core memory block (lands at step end).',
      parameters: {
        type: 'object',
        properties: {
          blockLabel: { type: 'string' },
          content: { type: 'string' },
        },
        required: ['blockLabel', 'content'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'read_log_slice',
      /*
       * The companion to the 256KB guard: a large tool result is written to the depot
       * and the model gets the head, the tail and this call to page through the
       * middle. Without the declaration the guard would produce output the model has
       * no way to read.
       */
      description:
        'Page a large tool output by callId, or inspect a Depot artifact by artifactUri / sha256 / linkId (metadata only: bytes, sha256, magic bytes, image header, duplicates).',
      parameters: {
        type: 'object',
        properties: {
          callId: { type: 'string' },
          artifactUri: { type: 'string' },
          sha256: { type: 'string' },
          linkId: { type: 'string' },
          keyword: { type: 'string' },
          page: { type: 'number' },
          pageSize: { type: 'number' },
        },
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'create_agent_schedule',
      description: 'Create a wakeup for yourself: a one-shot delay or a cron.',
      parameters: {
        type: 'object',
        properties: {
          triggerMode: { type: 'string', enum: ['DELAY_ONCE', 'CRON_REPEAT'] },
          delayMinutes: { type: 'number' },
          cronExpr: { type: 'string' },
          wakeReason: { type: 'string' },
          maxRuns: { type: 'number' },
          perRunTokenBudget: { type: 'number' },
        },
        required: ['triggerMode', 'wakeReason'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'cancel_agent_schedule',
      description: 'Cancel one of your own schedules.',
      parameters: {
        type: 'object',
        properties: { scheduleId: { type: 'string' } },
        required: ['scheduleId'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'list_my_schedules',
      description: 'List the schedules you created or that target you.',
      parameters: { type: 'object', properties: {} },
    },
  },
  {
    type: 'function',
    function: {
      name: 'grant_reserve_quota',
      description:
        'Draw reserve budget for a zone and this task (at most twice per task). ' +
        'Requires the inspection receipt a supervisor signs after checking the task.',
      parameters: {
        type: 'object',
        properties: {
          scopeType: { type: 'string', enum: ['ZONE'] },
          scopeId: { type: 'string' },
          topupTokens: { type: 'number' },
          evidenceRef: {
            type: 'string',
            description: 'Inspection receipt (evid_<ts>_<hmac>) for this task and zone.',
          },
          targetTaskId: {
            type: 'string',
            description:
              'The parked task to fund. Defaults to your own task; a supervisor granting '
              + 'for a worker must pass the suspendedTaskId from the inspection card.',
          },
          approverAgentId: {
            type: 'string',
            description: 'The supervisor who inspected the task; must match the receipt.',
          },
          stepSeq: {
            type: 'number',
            description: 'The checkpoint step the inspection covered; must match the receipt.',
          },
        },
        required: ['scopeType', 'scopeId', 'topupTokens', 'evidenceRef'],
      },
    },
  },
  ...V72_KERNEL_TOOL_DEFINITIONS,
];
