/**
 * Adapters between the zone tool vocabulary and the model tool vocabulary.
 *
 * A zone declares `{ name, description, inputSchema }` because that is what the
 * manifest format says; the model needs `{ type: 'function', function: {...} }`.
 * Converting in one place keeps both sides honest and makes the mismatch obvious
 * if either shape changes.
 */
import type { ZoneToolDefinition } from '@ai-town/shared-types';

/** Alias so both conversion directions name the same shape. */
export type ZoneToolDeclaration = ZoneToolDefinition;
import type { ToolDefinition } from '@ai-town/model-router';

/** Converts one zone tool declaration into a model tool definition. */
export function zoneToolToModelTool(zoneTool: ZoneToolDefinition): ToolDefinition {
  return {
    type: 'function',
    function: {
      name: zoneTool.name,
      description: zoneTool.description,
      parameters: zoneTool.inputSchema,
    },
  };
}

/** Converts a list of zone tool declarations. */
export function zoneToolsToModelTools(
  zoneTools: readonly ZoneToolDefinition[],
): ToolDefinition[] {
  const converted: ToolDefinition[] = [];
  for (const zoneTool of zoneTools) {
    if (!zoneTool.name) continue;
    converted.push(zoneToolToModelTool(zoneTool));
  }
  return converted;
}

/** Converts a model tool definition back to the manifest declaration shape. */
export function modelToolToZoneTool(tool: ToolDefinition): ZoneToolDeclaration {
  return {
    name: tool.function.name,
    description: tool.function.description ?? '',
    inputSchema: (tool.function.parameters ?? { type: 'object', properties: {} }) as Record<
      string,
      unknown
    >,
  };
}

/** Converts a list of model tool definitions back to manifest declarations. */
export function modelToolsToZoneTools(
  tools: readonly ToolDefinition[],
): ZoneToolDeclaration[] {
  const converted: ZoneToolDeclaration[] = [];
  for (const tool of tools) {
    if (!tool.function.name) continue;
    converted.push(modelToolToZoneTool(tool));
  }
  return converted;
}
