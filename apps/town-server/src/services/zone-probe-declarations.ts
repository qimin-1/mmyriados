/**
 * Reads a zone's declared inspection probes (`inspect.probes.json`).
 *
 * The foundry prompt asks every authored zone for at least one read-only probe
 * and the validator checks its shape, but nothing ever read the file: the
 * reviewer always fell back to a generic workspace diff, so an author's "here is
 * how you verify this" intent was never used.
 *
 * Root file first, then the `adapters/` location some packages use.
 */
import fs from 'node:fs/promises';
import path from 'node:path';

export interface ZoneProbeDeclaration {
  readonly name: string;
  /** Shape hint only; every probe runs as a read-only command. */
  readonly kind: string;
  readonly bin?: string;
  readonly args?: readonly string[];
}

export interface ZoneProbesResult {
  readonly probes: readonly ZoneProbeDeclaration[];
  readonly error?: string;
}

/** Rejects a zone id that could escape the zones root. */
function isSafeZoneName(zoneId: string): boolean {
  if (!zoneId || zoneId.length > 96) return false;
  if (zoneId === '.' || zoneId === '..') return false;
  for (const ch of zoneId) {
    const allowed =
      (ch >= 'a' && ch <= 'z') ||
      (ch >= 'A' && ch <= 'Z') ||
      (ch >= '0' && ch <= '9') ||
      ch === '.' ||
      ch === '_' ||
      ch === '-';
    if (!allowed) return false;
  }
  return true;
}

function toProbes(list: readonly unknown[]): ZoneProbeDeclaration[] {
  const out: ZoneProbeDeclaration[] = [];
  for (const entry of list) {
    if (!entry || typeof entry !== 'object') continue;
    const record = entry as Record<string, unknown>;
    const name = typeof record['name'] === 'string' ? record['name'] : '';
    if (!name) continue;
    const args = Array.isArray(record['args'])
      ? record['args'].filter((a): a is string => typeof a === 'string')
      : undefined;
    out.push({
      name,
      kind: typeof record['kind'] === 'string' ? record['kind'] : 'STATE',
      ...(typeof record['bin'] === 'string' ? { bin: record['bin'] } : {}),
      ...(args ? { args } : {}),
    });
  }
  return out;
}

/**
 * Loads the declared probes for one zone. A missing file yields an empty list —
 * probes are optional, so most municipal zones have none.
 */
export async function readZoneProbeDeclarations(
  dataDir: string,
  zoneId: string,
): Promise<ZoneProbesResult> {
  if (!isSafeZoneName(zoneId)) return { probes: [], error: `unsafe zone id: ${zoneId}` };

  const zoneDir = path.join(dataDir, 'zones', zoneId);
  const candidates = [
    // Spec layout first. The root location stays as a fallback for packages built before
    // this rule, the same way `tools.map.json` is handled.
    path.join(zoneDir, 'adapters', 'inspect.probes.json'),
    path.join(zoneDir, 'inspect.probes.json'),
  ];

  for (const file of candidates) {
    let raw: string;
    try {
      raw = await fs.readFile(file, 'utf8');
    } catch {
      continue;
    }
    try {
      /*
       * Two shapes are in use, and the reader must accept both.
       *
       * The authoring prompt says `{"probes": [...]}` and that is what it produces. The one
       * package on disk — `zone-ext-g7-1796660911` — declares a bare top-level array, so the
       * `parsed.probes` lookup found nothing and this zone reported zero probes while a
       * perfectly good declaration sat in its `adapters/` directory.
       */
      const parsed = JSON.parse(raw) as unknown;
      const list = Array.isArray(parsed)
        ? parsed
        : Array.isArray((parsed as { probes?: unknown }).probes)
          ? ((parsed as { probes: unknown[] }).probes)
          : [];
      return { probes: toProbes(list) };
    } catch (err) {
      return {
        probes: [],
        error: `${path.relative(zoneDir, file)} is not valid JSON: ${
          err instanceof Error ? err.message : String(err)
        }`,
      };
    }
  }

  return { probes: [] };
}
