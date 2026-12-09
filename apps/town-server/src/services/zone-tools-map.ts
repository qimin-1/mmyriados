/**
 * Zone tool declarations, from wherever a zone actually declares them.
 *
 * Three sources exist and they are not interchangeable:
 *   * municipal zones declare `tools` on their plugin object;
 *   * seeded zones carry `tools` inside `zones.ui_schema_json`;
 *   * a foundry-built dynamic zone (`zone-ext-*`) writes `tools.map.json` on
 *     disk and nothing else — its UI schema has widgets only.
 *
 * `loadZoneTools` used to read the first two and stop. Every zone the foundry
 * created therefore handed its worker an empty tool list: the tools were on
 * disk, resolvable by `runZoneTool` when called by name, but the model never saw
 * a declaration so it could never call one. That is the difference between "the
 * tool exists" and "the tool is reachable", and it broke the whole point of the
 * foundry.
 */
import fs from 'node:fs/promises';
import path from 'node:path';
import type { ToolDefinition } from '@ai-town/model-router';

/** Rejects anything that would escape the zones root. */
function isSafeZoneDirName(zoneId: string): boolean {
  if (!zoneId || zoneId.length > 96) return false;
  if (zoneId === '.' || zoneId === '..') return false;
  if (zoneId.includes('/') || zoneId.includes('\\')) return false;
  for (const ch of zoneId) {
    const ok =
      (ch >= 'a' && ch <= 'z') ||
      (ch >= 'A' && ch <= 'Z') ||
      (ch >= '0' && ch <= '9') ||
      ch === '.' ||
      ch === '_' ||
      ch === '-';
    if (!ok) return false;
  }
  return true;
}

interface DeclaredTool {
  name?: unknown;
  description?: unknown;
  inputSchema?: unknown;
}

/** Converts `{name, description, inputSchema}` entries into model tools. */
function toModelTools(entries: readonly unknown[]): ToolDefinition[] {
  const out: ToolDefinition[] = [];
  for (const entry of entries) {
    if (!entry || typeof entry !== 'object') continue;
    const tool = entry as DeclaredTool;
    const name = typeof tool.name === 'string' ? tool.name : '';
    if (!name) continue;
    out.push({
      type: 'function',
      function: {
        name,
        description: typeof tool.description === 'string' ? tool.description : '',
        parameters:
          tool.inputSchema && typeof tool.inputSchema === 'object'
            ? (tool.inputSchema as Record<string, unknown>)
            : { type: 'object', properties: {} },
      },
    });
  }
  return out;
}

export interface ZoneToolsFromDiskResult {
  readonly tools: ToolDefinition[];
  /** Populated only when a file existed but could not be used. */
  readonly error?: string;
}

/**
 * Reads `tools.map.json` for one zone directory.
 *
 * Both the root file and the spec §6.1 `adapters/tools.map.json` location are
 * accepted, root first, because the foundry's validator writes the root one.
 * A missing file is not an error — most municipal zones have none.
 */
export async function readZoneToolsMap(
  dataDir: string,
  zoneId: string,
): Promise<ZoneToolsFromDiskResult> {
  if (!isSafeZoneDirName(zoneId)) return { tools: [], error: `unsafe zone id: ${zoneId}` };

  const zoneDir = path.join(dataDir, 'zones', zoneId);
  const candidates = [
    path.join(zoneDir, 'tools.map.json'),
    path.join(zoneDir, 'adapters', 'tools.map.json'),
  ];

  for (const file of candidates) {
    let raw: string;
    try {
      raw = await fs.readFile(file, 'utf8');
    } catch {
      continue; // not there: try the next location
    }
    try {
      const parsed = JSON.parse(raw) as { tools?: unknown };
      const list = Array.isArray(parsed.tools) ? parsed.tools : [];
      return { tools: toModelTools(list) };
    } catch (err) {
      return {
        tools: [],
        error: `${path.relative(zoneDir, file)} is not valid JSON: ${
          err instanceof Error ? err.message : String(err)
        }`,
      };
    }
  }

  return { tools: [] };
}