import fs from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import {
  ZoneManifestSchema,
  ZoneUiSchema,
  type ZoneManifest,
  type ZoneUiSpec,
} from '@ai-town/shared-types';
import { validateV72UniversalZonePackage } from './zone-v72-schema.js';

const SHELL_INJECTION_PATTERNS: ReadonlyArray<{ label: string; regex: RegExp }> = [
  { label: 'command separator (;)', regex: /;/ },
  { label: 'logical chaining (&& / ||)', regex: /&&|\|\|/ },
  { label: 'pipe operator (|)', regex: /\|/ },
  { label: 'backtick substitution (`)', regex: /`/ },
  { label: 'subshell expansion ($())', regex: /\$\(/ },
  { label: 'redirection (> / <)', regex: /[<>]/ },
  { label: 'newline injection', regex: /[\r\n]/ },
  { label: 'inline shell invocation', regex: /\b(?:sh|bash|zsh|dash|cmd|powershell|pwsh)\s+(?:-c|\/c|-Command)\b/i },
  { label: 'eval/exec directive', regex: /\b(?:eval|exec)\s+/i },
];

const FORBIDDEN_HOST_PATHS = [
  '/etc/passwd',
  '/etc/shadow',
  '/root/',
  'vault.enc',
  '.env',
  'TOWN_MASTER_KEY',
];

/**
 * Which adapter a tool entry may declare.
 *
 * `EDGE_NODE` is included because spec §6.1 lists it as one of the three native
 * adapters: a zone may map a tool onto a paired external node (Linux box,
 * Windows desktop, phone) reached over the reverse WebSocket. The runtime
 * dispatches that case through the edge socket registry rather than the process
 * supervisor, so the validator must let it through.
 *
 * `EXTERNAL_DOCKER` is deliberately absent. It is the spec's opt-in fallback,
 * disabled by default, and a zone that asks for it should be told so plainly
 * instead of being silently downgraded or failing a generic schema check. The
 * refine below produces that message.
 */
export const TOOL_ADAPTERS = ['LOCAL_CLI_PTY', 'LOCAL_HTTP_SERVICE', 'INTERNAL', 'EDGE_NODE'] as const;

export const ToolMapEntrySchema = z.object({
  name: z.string().regex(/^[a-z][a-z0-9_]{1,63}$/),
  description: z.string().min(1).max(512),
  inputSchema: z.record(z.unknown()).default({ type: 'object', properties: {} }),
  adapter: z.enum(TOOL_ADAPTERS).optional(),
  bin: z.string().min(1).optional(),
  args: z.array(z.string()).default([]),
  httpMethod: z.enum(['GET', 'POST', 'PUT', 'PATCH', 'DELETE']).optional(),
  httpPath: z.string().startsWith('/').optional(),
  timeoutSec: z.number().int().min(1).max(3600).optional(),
});
export type ToolMapEntry = z.infer<typeof ToolMapEntrySchema>;

/**
 * Rejects `EXTERNAL_DOCKER` with the reason, before the enum produces a generic
 * "invalid option" message. Called by the zone validator for each tool entry so
 * an operator who reaches for the Docker fallback learns why it is unavailable.
 */
export function assertAdapterAvailable(adapterDeclared: unknown): string | null {
  if (adapterDeclared === 'EXTERNAL_DOCKER') {
    return (
      'EXTERNAL_DOCKER is a disabled optional fallback (spec §6.1): the core runs ' +
      'without Docker by design. Use LOCAL_CLI_PTY, LOCAL_HTTP_SERVICE or EDGE_NODE instead.'
    );
  }
  return null;
}

export const ToolsMapFileSchema = z.union([
  z.array(ToolMapEntrySchema),
  z.object({
    schema_version: z.string().optional(),
    tools: z.array(ToolMapEntrySchema),
  }),
]);

export const InspectProbeEntrySchema = z.object({
  name: z.string().regex(/^inspect_[a-z0-9_]+$/),
  description: z.string().min(1).max(512),
  probeType: z.enum(['WORKSPACE_DIFF', 'STATE_PROBE', 'TERMINAL_TAIL', 'HTTP_GET']),
  httpPath: z.string().startsWith('/').optional(),
  bin: z.string().min(1).optional(),
  args: z.array(z.string()).default([]),
});

export interface ZoneValidationResult {
  readonly ok: boolean;
  readonly errors: readonly string[];
  readonly warnings: readonly string[];
  readonly manifest?: ZoneManifest;
  readonly uiSchema?: ZoneUiSpec;
  readonly tools?: readonly ToolMapEntry[];
}

export interface ValidateZoneOptions {
  readonly requireUiSchema?: boolean;
  readonly requireToolsMap?: boolean;
}

function checkUnsafeString(fieldPath: string, value: string, errors: string[]): void {
  for (const pattern of SHELL_INJECTION_PATTERNS) {
    if (pattern.regex.test(value)) {
      errors.push(`Shell injection pattern (${pattern.label}) detected in ${fieldPath}`);
    }
  }
  for (const forbidden of FORBIDDEN_HOST_PATHS) {
    if (value.includes(forbidden)) {
      errors.push(`Forbidden host path/secret reference "${forbidden}" detected in ${fieldPath}`);
    }
  }
  if (/(^|[\\/])\.\.([\\/]|$)/.test(value)) {
    errors.push(`Path traversal ".." detected in ${fieldPath}`);
  }
}

async function readJsonFile(
  filePath: string,
): Promise<{ exists: boolean; data?: unknown; parseError?: string }> {
  try {
    const raw = await fs.readFile(filePath, 'utf8');
    try {
      return { exists: true, data: JSON.parse(raw) as unknown };
    } catch (err) {
      return {
        exists: true,
        parseError: `Invalid JSON in ${path.basename(filePath)}: ${(err as Error).message}`,
      };
    }
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
      return { exists: false };
    }
    throw err;
  }
}

/**
 * Deterministic static validator for .zone packages (zone.manifest.json, zone.ui.schema.json, tools.map.json).
 */
export async function validateZonePackage(
  zoneDir: string,
  options: ValidateZoneOptions = {},
): Promise<ZoneValidationResult> {
  const requireUiSchema = options.requireUiSchema ?? true;
  const requireToolsMap = options.requireToolsMap ?? true;
  const errors: string[] = [];
  const warnings: string[] = [];

  const resolvedZoneDir = path.resolve(zoneDir);

  // 1. zone.manifest.json
  const manifestRes = await readJsonFile(path.join(resolvedZoneDir, 'zone.manifest.json'));
  if (
    manifestRes.exists &&
    !manifestRes.parseError &&
    manifestRes.data &&
    typeof manifestRes.data === 'object' &&
    'schema' in manifestRes.data &&
    'id' in manifestRes.data &&
    !('zone_id' in manifestRes.data)
  ) {
    const v72Res = await validateV72UniversalZonePackage(resolvedZoneDir, manifestRes.data as Record<string, unknown>);
    return { ok: v72Res.ok, errors: v72Res.errors, warnings: v72Res.warnings };
  }
  let manifest: ZoneManifest | undefined;
  if (!manifestRes.exists) {
    errors.push('Missing required file: zone.manifest.json');
  } else if (manifestRes.parseError) {
    errors.push(manifestRes.parseError);
  } else {
    const parsed = ZoneManifestSchema.safeParse(manifestRes.data);
    if (!parsed.success) {
      for (const issue of parsed.error.issues) {
        errors.push(`zone.manifest.json [${issue.path.join('.')}]: ${issue.message}`);
      }
    } else {
      manifest = parsed.data;
      if (manifest.entrypoint) {
        checkUnsafeString('manifest.entrypoint.bin', manifest.entrypoint.bin, errors);
        manifest.entrypoint.args.forEach((arg, idx) =>
          checkUnsafeString(`manifest.entrypoint.args[${idx}]`, arg, errors),
        );
      }
    }
  }

  // 2. zone.ui.schema.json
  const uiRes = await readJsonFile(path.join(resolvedZoneDir, 'zone.ui.schema.json'));
  let uiSchema: ZoneUiSpec | undefined;
  if (!uiRes.exists) {
    if (requireUiSchema) {
      errors.push('Missing required file: zone.ui.schema.json');
    } else {
      warnings.push('Optional zone.ui.schema.json not found');
    }
  } else if (uiRes.parseError) {
    errors.push(uiRes.parseError);
  } else {
    const parsed = ZoneUiSchema.safeParse(uiRes.data);
    if (!parsed.success) {
      for (const issue of parsed.error.issues) {
        errors.push(`zone.ui.schema.json [${issue.path.join('.')}]: ${issue.message}`);
      }
    } else {
      uiSchema = parsed.data;
    }
  }

  // 3. tools.map.json
  const toolsRes = await readJsonFile(path.join(resolvedZoneDir, 'tools.map.json'));
  let tools: ToolMapEntry[] | undefined;
  if (!toolsRes.exists) {
    if (requireToolsMap) {
      errors.push('Missing required file: tools.map.json');
    } else {
      warnings.push('Optional tools.map.json not found');
    }
  } else if (toolsRes.parseError) {
    errors.push(toolsRes.parseError);
  } else {
    /*
     * Check for the disabled adapter before schema validation, so the operator
     * gets the reason rather than an "invalid enum option" message that does not
     * say why or what to use instead.
     */
    const rawList = Array.isArray(toolsRes.data)
      ? toolsRes.data
      : (toolsRes.data as { tools?: unknown }).tools;
    if (Array.isArray(rawList)) {
      for (const raw of rawList) {
        const declared = (raw as { adapter?: unknown }).adapter;
        const refusal = assertAdapterAvailable(declared);
        if (refusal) {
          const name = String((raw as { name?: unknown }).name ?? '?');
          errors.push(`tools.map.json[${name}]: ${refusal}`);
        }
      }
    }

    const parsed = ToolsMapFileSchema.safeParse(toolsRes.data);
    if (!parsed.success) {
      for (const issue of parsed.error.issues) {
        errors.push(`tools.map.json [${issue.path.join('.')}]: ${issue.message}`);
      }
    } else {
      const list = Array.isArray(parsed.data) ? parsed.data : parsed.data.tools;
      const seenNames = new Set<string>();
      for (let i = 0; i < list.length; i += 1) {
        const entry = list[i]!;
        if (seenNames.has(entry.name)) {
          errors.push(`tools.map.json duplicate tool name: ${entry.name}`);
        }
        seenNames.add(entry.name);
        if (entry.bin) {
          checkUnsafeString(`tools.map.json[${entry.name}].bin`, entry.bin, errors);
        }
        entry.args.forEach((arg, argIdx) =>
          checkUnsafeString(`tools.map.json[${entry.name}].args[${argIdx}]`, arg, errors),
        );
        if (entry.httpPath) {
          checkUnsafeString(`tools.map.json[${entry.name}].httpPath`, entry.httpPath, errors);
        }
      }
      tools = list;
    }
  }

  // 4. Optional inspect.probes.json
  const probesRes = await readJsonFile(path.join(resolvedZoneDir, 'inspect.probes.json'));
  if (probesRes.exists) {
    if (probesRes.parseError) {
      errors.push(probesRes.parseError);
    } else {
      const parsedProbes = z.array(InspectProbeEntrySchema).safeParse(probesRes.data);
      if (!parsedProbes.success) {
        for (const issue of parsedProbes.error.issues) {
          errors.push(`inspect.probes.json [${issue.path.join('.')}]: ${issue.message}`);
        }
      } else {
        for (const probe of parsedProbes.data) {
          if (probe.bin) {
            checkUnsafeString(`inspect.probes.json[${probe.name}].bin`, probe.bin, errors);
          }
          probe.args.forEach((arg, idx) =>
            checkUnsafeString(`inspect.probes.json[${probe.name}].args[${idx}]`, arg, errors),
          );
        }
      }
    }
  }

  return {
    ok: errors.length === 0,
    errors,
    warnings,
    manifest,
    uiSchema,
    tools,
  };
}
