/**
 * Small pure helpers used by the task executor and its tests.
 *
 * Kept apart from the executor so hashing, string composition, directive parsing
 * and tool-manifest extraction can be unit-tested without a database or a model.
 */
import crypto from 'node:crypto';
import type { ToolDefinition } from '@ai-town/model-router';

/** Prefix for role master prompts stored in the prompt_templates table. */
export const ROLE_PROMPT_PREFIX = 'role:';

/** Deterministic idempotency key for a step (used by checkpoint replay). */
export function stepIdempotencyKey(taskId: string, step: number): string {
  const hasher = crypto.createHash('sha256');
  hasher.update(Buffer.from(taskId + ':' + String(step), 'utf8'));
  return hasher.digest('hex').slice(0, 32);
}

/** Memory namespace for an agent; built here so no caller assembles it inline. */
export function memoryNamespaceFor(agentId: string): string {
  return ['agent:', agentId].join('');
}

/** Template key for a role's master prompt. */
export function rolePromptKey(role: string): string {
  return ROLE_PROMPT_PREFIX.concat(role);
}

/** Localised label for the thinking pulse at a given tool hop. */
export function stepStageLabel(step: number): string {
  return ['工具第 ', String(step), ' 跳'].join('');
}

/** Error text for an RBAC refusal. */
export function rbacRefusal(role: string, toolName: string): string {
  return ['ERROR: role ', role, ' may not call ', toolName].join('');
}

/** Conversation excerpt handed to the fact extractor. */
export function conversationExcerpt(taskTitle: string, conclusion: string): string {
  return ['工单：', taskTitle, '\n结论：', conclusion].join('');
}

/** Default role prompt when the templates table has nothing for the role. */
export function defaultRolePrompt(role: string): string {
  return [
    '你是 ',
    role,
    '，正在执行工单。先思考再调用合适的工具，最后用一两句话总结交付物。',
  ].join('');
}

/** Summary used when the tool loop hits its step ceiling. */
export function stepCeilingSummary(maxSteps: number): string {
  return ['已完成 ', String(maxSteps), ' 步工具操作，达到单任务步数上限。'].join('');
}

/**
 * Normalises the `pending_user_directives` column into plain strings.
 *
 * The column holds either strings or `{ text }` objects depending on which route
 * wrote it, so the shape is normalised once here instead of at each call site.
 */
export function normalizeDirectives(value: unknown): string[] {
  if (!Array.isArray(value)) return [];

  return value
    .map((entry) => {
      if (typeof entry === 'string') return entry;
      if (entry && typeof entry === 'object') {
        const maybeText = (entry as Record<string, unknown>).text;
        if (typeof maybeText === 'string') return maybeText;
      }
      return '';
    })
    .filter((text) => text.length > 0);
}

/** Extracts tool declarations from a zone's saved ui schema, if present. */
export function extractZoneTools(uiSchema: unknown): ToolDefinition[] {
  if (!uiSchema || typeof uiSchema !== 'object') return [];
  const tools = (uiSchema as { tools?: unknown }).tools;
  if (!Array.isArray(tools)) return [];

  return tools
    .filter((entry): entry is Record<string, unknown> => Boolean(entry) && typeof entry === 'object')
    .map((entry) => ({
      type: 'function' as const,
      function: {
        name: String(entry['name'] ?? ''),
        description: String(entry['description'] ?? ''),
        parameters: (entry['inputSchema'] as Record<string, unknown>) ?? {
          type: 'object',
          properties: {},
        },
      },
    }))
    .filter((def) => def.function.name.length > 0);
}
