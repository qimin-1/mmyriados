/**
 * Kernel tool declarations sent to the model.
 *
 * Split from the executor so the manifest can be inspected (and asserted in a
 * test) without importing the executor's runtime dependencies. Keep this list
 * small and stable: it is the prefix the upstream cache hashes.
 */
import type { ToolDefinition } from '@ai-town/model-router';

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
  {
    type: 'function',
    function: {
      name: 'browse_archive_tree',
      description: 'Browse the five-level archive tree.',
      parameters: { type: 'object', properties: { parentId: { type: 'string' } } },
    },
  },
];
