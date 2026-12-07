/**
 * Zone tool extraction, with the shape conversion applied.
 *
 * A zone's saved ui schema declares tools as `{ name, description, inputSchema }`.
 * The model wants `{ type, function: {...} }`. This module does the conversion so
 * callers only ever see model-shaped definitions.
 */
import type { ToolDefinition } from '@ai-town/model-router';
import type { ZoneToolDefinition } from '@ai-town/shared-types';

import { zoneToolsToModelTools } from './executor-tool-shapes.js';

/** Pulls the tool declarations out of a saved ui schema, tolerating any shape. */
export function readZoneToolDeclarations(uiSchema: unknown): ZoneToolDefinition[] {
  if (!uiSchema || typeof uiSchema !== 'object') return [];
  const raw = (uiSchema as { tools?: unknown }).tools;
  if (!Array.isArray(raw)) return [];

  const declarations: ZoneToolDefinition[] = [];
  for (const entry of raw) {
    if (!entry || typeof entry !== 'object') continue;
    const record = entry as Record<string, unknown>;
    const name = typeof record['name'] === 'string' ? record['name'] : '';
    if (!name) continue;
    declarations.push({
      name,
      description: typeof record['description'] === 'string' ? record['description'] : '',
      inputSchema:
        record['inputSchema'] && typeof record['inputSchema'] === 'object'
          ? (record['inputSchema'] as Record<string, unknown>)
          : { type: 'object', properties: {} },
    });
  }
  return declarations;
}

/** Extracts model-shaped tool definitions from a saved ui schema. */
export function extractZoneTools(uiSchema: unknown): ToolDefinition[] {
  return zoneToolsToModelTools(readZoneToolDeclarations(uiSchema));
}
