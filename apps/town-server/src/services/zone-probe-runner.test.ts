/**
 * The reviewer runs the probes it was told about, instead of quoting their names.
 *
 * `readZoneProbeDeclarations` loaded `inspect.probes.json` and `collectEvidence`
 * joined the probe names into the prompt, so a verdict rested on "the zone declares a
 * check called smoke" rather than on what that check returned. An author's own claim
 * about their own work is not evidence.
 */
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

import { runZoneProbe, runZoneProbes } from './zone-probe-runner.js';
import type { ZoneProbeDeclaration } from './zone-probe-declarations.js';

const created: string[] = [];

async function zoneFixture(files: Record<string, string>): Promise<string> {
  const root = await mkdtemp(path.join(tmpdir(), 'probe-zone-'));
  created.push(root);
  await mkdir(path.join(root, 'zones', 'zone.test'), { recursive: true });
  for (const [name, body] of Object.entries(files)) {
    await writeFile(path.join(root, 'zones', 'zone.test', name), body, 'utf8');
  }
  return root;
}

afterEach(async () => {
  for (const dir of created.splice(0)) await rm(dir, { recursive: true, force: true });
});

function probe(over: Partial<ZoneProbeDeclaration> = {}): ZoneProbeDeclaration {
  return { name: 'smoke', kind: 'SMOKE', ...over };
}

describe('a probe is executed, not described', () => {
  it('runs a read-only binary in the zone directory and captures its output', async () => {
    const dataDir = await zoneFixture({ 'answer.txt': 'forty-two\n' });
    const report = await runZoneProbes(dataDir, 'zone.test', [
      probe({ bin: 'cat', args: ['answer.txt'] }),
    ]);

    expect(report).toContain('PASS');
    expect(report).toContain('forty-two');
  });

  it('reports a non-zero exit as FAIL with its output, rather than throwing', async () => {
    const dataDir = await zoneFixture({});
    const report = await runZoneProbes(dataDir, 'zone.test', [
      probe({ name: 'missing', bin: 'cat', args: ['absent.txt'] }),
    ]);

    expect(report).toContain('FAIL');
    // cat prints the reason on stderr; the reviewer must see it.
    expect(report.toLowerCase()).toContain('absent');
  });

  it('refuses a binary that is not on the read-only list', async () => {
    const dataDir = await zoneFixture({});
    const result = await runZoneProbe(probe({ bin: 'rm', args: ['-rf', 'x'] }), {
      zoneDir: path.join(dataDir, 'zones', 'zone.test'),
    });

    expect(result.refused).toContain('not a read-only verb');
    expect(result.exitCode).toBeNull();
  });

  it('refuses an argument that leaves the zone directory', async () => {
    const dataDir = await zoneFixture({});
    const zoneDir = path.join(dataDir, 'zones', 'zone.test');

    const parent = await runZoneProbe(probe({ bin: 'cat', args: ['../secret'] }), { zoneDir });
    expect(parent.refused).toContain('leaves the zone directory');

    const absolute = await runZoneProbe(probe({ bin: 'cat', args: ['/etc/passwd'] }), { zoneDir });
    expect(absolute.refused).toContain('leaves the zone directory');
  });

  it('kills a probe that hangs instead of holding the review open', async () => {
    /*
     * A hanging probe, in the only shape a probe may now take.
     *
     * `sh -c` was removed on purpose: it let a declaration run arbitrary shell text.
     * A script-mode interpreter reading a zone-relative file is the supported form,
     * so the hanging fixture is a script that sleeps.
     */
    const dataDir = await zoneFixture({
      'hang.py': 'import time\ntime.sleep(5)\n',
    });
    const started = Date.now();
    const result = await runZoneProbe(
      probe({ bin: 'python3', args: ['hang.py'] }),
      {
        zoneDir: path.join(dataDir, 'zones', 'zone.test'),
        timeoutMs: 400,
      },
    );

    expect(result.timedOut).toBe(true);
    expect(Date.now() - started).toBeLessThan(3_000);
  });

  it('caps how many probes one review runs', async () => {
    const dataDir = await zoneFixture({});
    const many = Array.from({ length: 7 }, (_, i) => probe({ name: `p${String(i)}`, bin: 'true' }));
    const report = await runZoneProbes(dataDir, 'zone.test', many);

    expect(report).toContain('p0');
    expect(report).toContain('3 more probe(s) not run');
  });

  it('says the package is missing instead of returning an empty block', async () => {
    const dataDir = await zoneFixture({});
    const report = await runZoneProbes(dataDir, 'zone.absent', [probe({ bin: 'true' })]);
    expect(report).toContain('package directory missing');
  });

  it('returns an empty string when the zone declares no probes', async () => {
    const dataDir = await zoneFixture({});
    expect(await runZoneProbes(dataDir, 'zone.test', [])).toBe('');
  });
});
