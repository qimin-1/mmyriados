/**
 * V7.2 Chapter 09 universal 4-file zone package validator:
 * - zone.manifest.json
 * - adapters/tools.map.json
 * - adapters/inspect.probes.json
 * - zone.ui.schema.json
 * - optional integrity.json (SHA-256 verification)
 */
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';

const ZONE_ID_REGEX = /^(?:zone|ext|edge)\.[a-z0-9][a-z0-9._-]{0,58}$/;

export const ZoneV72ManifestSchema = z
  .object({
    schema: z.string().regex(/^\d+\.\d+(?:\.\d+)?$/),
    id: z.string().regex(ZONE_ID_REGEX),
    version: z.string().min(1).max(32),
    name: z.string().min(1).max(128),
    source: z
      .object({
        kind: z.enum(['BUILTIN', 'FIXTURE', 'GIT', 'LOCAL_DIR', 'RECIPE', 'EDGE']),
        revision: z.string().min(1),
        licenseRef: z.string().optional(),
      })
      .strict(),
    adapter: z.enum(['LOCAL_CLI_PTY', 'LOCAL_HTTP_SERVICE', 'INTERNAL', 'EDGE_NODE']),
    lifecycle: z.enum(['EPHEMERAL_JOB', 'ONDEMAND_SERVICE', 'RESIDENT', 'EDGE_DEVICE']),
    entry: z.string().min(1),
    compat: z.record(z.unknown()).optional(),
    capabilities: z.array(z.string().min(1)).min(1),
    requiredZones: z.array(z.string()).default([]),
    optionalZones: z.array(z.string()).default([]),
    permissions: z.record(z.unknown()).default({}),
    resources: z.record(z.unknown()).optional(),
    timeouts: z.record(z.unknown()).optional(),
    data: z.record(z.unknown()).optional(),
    health: z.object({ probe: z.string().min(1) }).passthrough().optional(),
    events: z
      .object({
        publish: z.array(z.string()).default([]),
        subscribe: z.array(z.string()).default([]),
      })
      .default({ publish: [], subscribe: [] }),
    bindings: z.object({
      tools: z.string().min(1),
      probes: z.string().min(1),
      ui: z.string().min(1),
    }),
    configSchema: z.record(z.unknown()).optional(),
    extensions: z.record(z.unknown()).optional(),
  })
  .strict();

export const ZoneV72ToolsFileSchema = z
  .object({
    schema: z.string().regex(/^\d+\.\d+/),
    zoneId: z.string().regex(ZONE_ID_REGEX),
    tools: z
      .array(
        z
          .object({
            id: z.string().min(1),
            capability: z.string().min(1),
            plane: z.enum(['ACTION', 'INSPECTION', 'BACKGROUND']).default('ACTION'),
            probes: z.array(z.string()).default([]),
            emits: z.array(z.string()).default([]),
          })
          .passthrough(),
      )
      .min(1),
    extensions: z.record(z.unknown()).optional(),
  })
  .strict();

export const ZoneV72ProbesFileSchema = z
  .object({
    schema: z.string().regex(/^\d+\.\d+/),
    zoneId: z.string().regex(ZONE_ID_REGEX),
    probes: z
      .array(
        z
          .object({
            id: z.string().min(1),
            kind: z.string().min(1),
            plane: z.enum(['INSPECTION', 'ACTION', 'BACKGROUND']).default('INSPECTION'),
          })
          .passthrough(),
      )
      .min(1),
    extensions: z.record(z.unknown()).optional(),
  })
  .strict();

export const ZoneV72UiFileSchema = z
  .object({
    schema: z.string().regex(/^\d+\.\d+/),
    zoneId: z.string().regex(ZONE_ID_REGEX),
    building: z.record(z.unknown()).optional(),
    widgets: z.array(z.record(z.unknown())).default([]),
    actions: z.array(z.record(z.unknown())).default([]),
    extensions: z.record(z.unknown()).optional(),
  })
  .passthrough();

function isContainedRelativePath(rootDir: string, relPath: string): boolean {
  if (!relPath || path.isAbsolute(relPath) || relPath.includes('..')) return false;
  const resolved = path.resolve(rootDir, relPath);
  return resolved.startsWith(rootDir + path.sep);
}

function majorVersion(schemaVer: string): number {
  return Number(schemaVer.split('.')[0] ?? NaN);
}

async function readJsonChecked(absPath: string): Promise<{ ok: true; data: unknown } | { ok: false; err: string }> {
  try {
    const raw = await fs.readFile(absPath, 'utf8');
    return { ok: true, data: JSON.parse(raw) as unknown };
  } catch (err) {
    return { ok: false, err: `Failed reading ${path.basename(absPath)}: ${err instanceof Error ? err.message : String(err)}` };
  }
}

export async function validateV72UniversalZonePackage(
  resolvedZoneDir: string,
  rawManifest: Record<string, unknown>,
): Promise<{ ok: boolean; errors: string[]; warnings: string[]; zoneId?: string }> {
  const errors: string[] = [];
  const warnings: string[] = [];

  if (rawManifest['adapter'] === 'EXTERNAL_DOCKER') {
    errors.push('EXTERNAL_DOCKER is disabled by V7.2 spec §6.1');
  }

  if (typeof rawManifest['schema'] === 'string' && majorVersion(rawManifest['schema']) !== 1) {
    errors.push(`Unsupported zone.manifest.json schema major version: ${rawManifest['schema']}`);
  }
  const mParsed = ZoneV72ManifestSchema.safeParse(rawManifest);
  if (!mParsed.success) {
    for (const issue of mParsed.error.issues) {
      errors.push(`zone.manifest.json [${issue.path.join('.')}]: ${issue.message}`);
    }
    return { ok: false, errors, warnings };
  }
  const m = mParsed.data;

  for (const [label, rel] of [
    ['entry', m.entry],
    ['bindings.tools', m.bindings.tools],
    ['bindings.probes', m.bindings.probes],
    ['bindings.ui', m.bindings.ui],
    ...(m.source.licenseRef ? ([['source.licenseRef', m.source.licenseRef]] as Array<[string, string]>) : []),
  ]) {
    if (label && rel && !isContainedRelativePath(resolvedZoneDir, rel)) {
      errors.push(`Relative path violation for ${label}: ${rel}`);
    }
  }

  // Load bound 3 sibling files
  const [toolsRaw, probesRaw, uiRaw] = await Promise.all([
    readJsonChecked(path.resolve(resolvedZoneDir, m.bindings.tools)),
    readJsonChecked(path.resolve(resolvedZoneDir, m.bindings.probes)),
    readJsonChecked(path.resolve(resolvedZoneDir, m.bindings.ui)),
  ]);

  let toolCaps: string[] = [];
  let toolProbeRefs: string[] = [];
  let toolEmits: string[] = [];
  if (!toolsRaw.ok) errors.push(toolsRaw.err);
  else {
    const tParsed = ZoneV72ToolsFileSchema.safeParse(toolsRaw.data);
    if (!tParsed.success) {
      tParsed.error.issues.forEach((i) => errors.push(`tools.map.json [${i.path.join('.')}]: ${i.message}`));
    } else {
      if (tParsed.data.zoneId !== m.id) errors.push(`tools.map.json zoneId mismatch: ${tParsed.data.zoneId} != ${m.id}`);
      if (majorVersion(tParsed.data.schema) !== 1) errors.push(`Unsupported tools.map.json major version: ${tParsed.data.schema}`);
      toolCaps = tParsed.data.tools.map((t) => t.capability);
      toolProbeRefs = tParsed.data.tools.flatMap((t) => t.probes);
      toolEmits = tParsed.data.tools.flatMap((t) => t.emits);
    }
  }

  const probeIds = new Set<string>();
  if (!probesRaw.ok) errors.push(probesRaw.err);
  else {
    const pParsed = ZoneV72ProbesFileSchema.safeParse(probesRaw.data);
    if (!pParsed.success) {
      pParsed.error.issues.forEach((i) => errors.push(`inspect.probes.json [${i.path.join('.')}]: ${i.message}`));
    } else {
      if (pParsed.data.zoneId !== m.id) errors.push(`inspect.probes.json zoneId mismatch: ${pParsed.data.zoneId} != ${m.id}`);
      if (majorVersion(pParsed.data.schema) !== 1) errors.push(`Unsupported inspect.probes.json major version: ${pParsed.data.schema}`);
      for (const p of pParsed.data.probes) probeIds.add(p.id);
    }
  }

  if (!uiRaw.ok) errors.push(uiRaw.err);
  else {
    const uParsed = ZoneV72UiFileSchema.safeParse(uiRaw.data);
    if (!uParsed.success) {
      uParsed.error.issues.forEach((i) => errors.push(`zone.ui.schema.json [${i.path.join('.')}]: ${i.message}`));
    } else if (uParsed.data.zoneId !== m.id) {
      errors.push(`zone.ui.schema.json zoneId mismatch: ${uParsed.data.zoneId} != ${m.id}`);
    }
  }

  // Cross-file reference consistency
  const capSet = new Set(m.capabilities);
  for (const cap of toolCaps) {
    if (!capSet.has(cap)) errors.push(`Tool capability "${cap}" not declared in zone.manifest.json capabilities`);
  }
  const pubSet = new Set(m.events.publish);
  for (const ev of toolEmits) {
    if (!pubSet.has(ev)) errors.push(`Tool emitted event "${ev}" not declared in zone.manifest.json events.publish`);
  }
  for (const pRef of toolProbeRefs) {
    if (!probeIds.has(pRef)) errors.push(`Tool probe reference "${pRef}" missing in inspect.probes.json`);
  }
  if (m.health?.probe && !probeIds.has(m.health.probe)) {
    errors.push(`Manifest health probe "${m.health.probe}" missing in inspect.probes.json`);
  }

  // Optional integrity.json SHA-256 verification
  const intPath = path.join(resolvedZoneDir, 'integrity.json');
  try {
    const intRaw = await fs.readFile(intPath, 'utf8');
    const parsedInt = JSON.parse(intRaw) as { files?: Record<string, string> };
    if (parsedInt.files && typeof parsedInt.files === 'object') {
      for (const [relFile, expectedHex] of Object.entries(parsedInt.files)) {
        if (!isContainedRelativePath(resolvedZoneDir, relFile)) {
          errors.push(`integrity.json invalid path: ${relFile}`);
          continue;
        }
        const bytes = await fs.readFile(path.join(resolvedZoneDir, relFile)).catch(() => null);
        if (!bytes) {
          errors.push(`integrity.json missing file: ${relFile}`);
          continue;
        }
        const actual = crypto.createHash('sha256').update(bytes).digest('hex');
        if (actual !== expectedHex) {
          errors.push(`integrity.json checksum mismatch for ${relFile}`);
        }
      }
    }
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
      errors.push(`integrity.json unreadable: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  return { ok: errors.length === 0, errors, warnings, zoneId: m.id };
}
