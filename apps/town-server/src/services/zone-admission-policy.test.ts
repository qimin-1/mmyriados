import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { readZoneProbeDeclarations } from './zone-probe-declarations.js';
import { decideZoneAdmission, zoneNeedsApproval } from './zone-admission-policy.js';

let root: string;

beforeAll(async () => {
  root = await mkdtemp(path.join(os.tmpdir(), 'zone-probes-'));
});

afterAll(async () => {
  await rm(root, { recursive: true, force: true });
});

/** Writes inside the temp root only; a stray path is a test bug. */
async function writeAt(zoneId: string, relPath: string, body: string): Promise<void> {
  const zoneRoot = path.resolve(root, 'zones', zoneId);
  const full = path.resolve(zoneRoot, relPath);
  if (full !== zoneRoot && !full.startsWith(zoneRoot + path.sep)) {
    throw new Error(`fixture path escapes the temp root: ${relPath}`);
  }
  await mkdir(path.dirname(full), { recursive: true });
  await writeFile(full, body, 'utf8');
}

describe('readZoneProbeDeclarations', () => {
  it('reads probes from the zone root', async () => {
    await writeAt(
      'zone-ext-a',
      'inspect.probes.json',
      JSON.stringify({
        probes: [{ name: 'state_ok', kind: 'STATE', bin: 'adapters/probe.py', args: [] }],
      }),
    );
    const result = await readZoneProbeDeclarations(root, 'zone-ext-a');
    expect(result.error).toBeUndefined();
    expect(result.probes).toHaveLength(1);
    expect(result.probes[0]).toMatchObject({ name: 'state_ok', kind: 'STATE' });
  });

  it('prefers the spec adapters/ file over the legacy root file', async () => {
    await writeAt(
      'zone-ext-b',
      'inspect.probes.json',
      JSON.stringify({ probes: [{ name: 'root' }] }),
    );
    await writeAt(
      'zone-ext-b',
      'adapters/inspect.probes.json',
      JSON.stringify({ probes: [{ name: 'nested' }] }),
    );
    const result = await readZoneProbeDeclarations(root, 'zone-ext-b');
    // Spec §6.1 layout wins; the root file is the legacy fallback, same rule as tools.map.json.
    expect(result.probes.map((p) => p.name)).toEqual(['nested']);
  });

  it('falls back to the root file when adapters/ is absent', async () => {
    await writeAt(
      'zone-ext-c',
      'adapters/inspect.probes.json',
      JSON.stringify({ probes: [{ name: 'nested', kind: 'PROCESS' }] }),
    );
    const result = await readZoneProbeDeclarations(root, 'zone-ext-c');
    expect(result.probes[0]).toMatchObject({ name: 'nested', kind: 'PROCESS' });
  });

  it('treats a missing file as no probes, not an error', async () => {
    const result = await readZoneProbeDeclarations(root, 'zone-ext-none');
    expect(result.probes).toEqual([]);
    expect(result.error).toBeUndefined();
  });

  it('reports malformed JSON instead of silently dropping the probes', async () => {
    await writeAt('zone-ext-bad', 'inspect.probes.json', '{ "probes": [');
    const result = await readZoneProbeDeclarations(root, 'zone-ext-bad');
    expect(result.error).toContain('not valid JSON');
  });

  it('skips entries with no name', async () => {
    await writeAt(
      'zone-ext-d',
      'inspect.probes.json',
      JSON.stringify({ probes: [{ kind: 'STATE' }, { name: 'ok' }] }),
    );
    const result = await readZoneProbeDeclarations(root, 'zone-ext-d');
    expect(result.probes.map((p) => p.name)).toEqual(['ok']);
  });

  it.each(['..', '../x', 'a/b', 'a\\b', ''])('refuses unsafe zone id %s', async (zoneId) => {
    const result = await readZoneProbeDeclarations(root, zoneId);
    expect(result.probes).toEqual([]);
    expect(result.error).toContain('unsafe zone id');
  });
});

describe('zoneNeedsApproval', () => {
  it('only the guarded modes ask for approval', () => {
    expect(zoneNeedsApproval('FULL_OPEN_SANDBOX')).toBe(false);
    expect(zoneNeedsApproval('BALANCED_GUARDED')).toBe(true);
    expect(zoneNeedsApproval('STRICT_SUPERVISED')).toBe(true);
  });
});

describe('decideZoneAdmission', () => {
  it('passes straight through in the open sandbox and carries no request', () => {
    const decision = decideZoneAdmission({
      zoneId: 'zone-ext-x',
      displayName: 'X',
      stagedDir: '/tmp/staged',
      autonomyMode: 'FULL_OPEN_SANDBOX',
    });
    expect(decision.requiresApproval).toBe(false);
    expect(decision.request).toBeUndefined();
  });

  it('describes the request it wants recorded in a guarded mode', () => {
    const decision = decideZoneAdmission({
      zoneId: 'zone-ext-y',
      displayName: 'Y',
      stagedDir: '/tmp/staged-y',
      autonomyMode: 'STRICT_SUPERVISED',
    });

    expect(decision.requiresApproval).toBe(true);
    expect(decision.request).toMatchObject({
      agentId: 'foundry-architect',
      zoneId: 'zone-ext-y',
      riskCategory: 'NEW_ZONE_INSTALL',
    });
    // The staged dir travels with the request so a rejection leaves no trace and
    // an approval knows exactly which package to register.
    expect(decision.request?.frozenCallArgs['stagedDir']).toBe('/tmp/staged-y');
  });

  it('honours an explicit requesting agent', () => {
    const decision = decideZoneAdmission({
      zoneId: 'zone-ext-z',
      displayName: 'Z',
      stagedDir: '/tmp/z',
      autonomyMode: 'BALANCED_GUARDED',
      agentId: 'mayor',
    });
    expect(decision.request?.agentId).toBe('mayor');
  });
});
