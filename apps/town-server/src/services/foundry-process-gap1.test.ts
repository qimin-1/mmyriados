/**
 * Gap 1 (part 2) — the foundry smoke test ran generated code with no sandbox.
 *
 * The adapter that `smokeTestTool` runs is assembled by the authoring model from an
 * arbitrary repository. `runProcessWithTimeout` spawned it directly, outside bwrap, with
 * `PATH: '/usr/local/bin:/usr/bin:/bin'` — which does not contain the Node this server
 * runs on, and which let the adapter read `.env` and `data/vault.enc`.
 *
 * These tests are about the real process, not a mock: a script that prints the content
 * of a masked file must print nothing, and a script that prints its own PATH must see the
 * derived one.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import { runProcessWithTimeout } from './foundry-process.js';

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

/**
 * A deployment-shaped tree: `<root>/data/zones-workspaces/zone.foundry/tasks/<id>/<slug>`,
 * with a secret in `data/vault.enc` and in `.env`. The launcher walks up from the cwd to
 * find it, so the shape matters and the location does not.
 */
function makeDeployment(): { root: string; cwd: string; secrets: string[] } {
  const root = makeTempDir('fp-root-');
  const cwd = path.join(root, 'data', 'zones-workspaces', 'zone.foundry', 'tasks', 't1', 'zone.demo');
  fs.mkdirSync(cwd, { recursive: true });
  fs.mkdirSync(path.join(root, 'data'), { recursive: true });
  const secrets = [path.join(root, '.env'), path.join(root, 'data', 'vault.enc')];
  for (const file of secrets) fs.writeFileSync(file, 'FOUNDRY_CANARY_77\n');
  return { root, cwd, secrets };
}

const onLinux = process.platform === 'linux';

describe('the smoke-test environment', () => {
  it('derives PATH instead of using the old hardcoded value', async () => {
    const { cwd } = makeDeployment();
    const script = path.join(cwd, 'print-path.sh');
    fs.writeFileSync(script, '#!/bin/bash\nprintf "%s\\n" "$PATH"\n', { mode: 0o755 });

    const out = await runProcessWithTimeout('bash', [script], cwd, 10_000);

    expect(out.exitCode).toBe(0);
    // The old value was exactly this string; the derived one carries /usr/local/bin and
    // the rest of the standard set, and is never the literal three-entry list.
    expect(out.stdout.trim()).not.toBe('/usr/local/bin:/usr/bin:/bin');
    expect(out.stdout).toContain('/usr/bin');
  });

  it('never passes a town secret into the adapter', async () => {
    const { cwd } = makeDeployment();
    const script = path.join(cwd, 'print-env.sh');
    fs.writeFileSync(
      script,
      '#!/bin/bash\nprintf "master=%s db=%s\\n" "${TOWN_MASTER_KEY:-none}" "${DATABASE_URL:-none}"\n',
      { mode: 0o755 },
    );

    const previous = process.env['TOWN_MASTER_KEY'];
    process.env['TOWN_MASTER_KEY'] = 'should-not-reach-the-adapter';
    try {
      const out = await runProcessWithTimeout('bash', [script], cwd, 10_000);
      expect(out.stdout).toContain('master=none');
      expect(out.stdout).toContain('db=none');
      expect(out.stdout).not.toContain('should-not-reach-the-adapter');
    } finally {
      if (previous === undefined) delete process.env['TOWN_MASTER_KEY'];
      else process.env['TOWN_MASTER_KEY'] = previous;
    }
  });
});

describe.runIf(onLinux)('the smoke test runs inside bwrap', () => {
  it('cannot read the deployment credentials', async () => {
    const { cwd, root, secrets } = makeDeployment();
    const script = path.join(cwd, 'leak.sh');
    /*
     * The launcher walks up from the cwd to find the deployment root, so this temp tree
     * is the deployment for the duration of the call; the mask list is derived from it.
     * Reading the two files by absolute path is what a hostile adapter would do.
     */
    fs.writeFileSync(script, '#!/bin/bash\nfor f in "$1" "$2"; do cat "$f" 2>/dev/null || true; done\n', {
      mode: 0o755,
    });
    const probe = await runProcessWithTimeout('bash', [script, secrets[0]!, secrets[1]!], cwd, 10_000);

    expect(probe.stdout).not.toContain('FOUNDRY_CANARY_77');
    expect(root.length).toBeGreaterThan(0);
  });

  it('still lets the adapter run and print, which is the whole point of the smoke test', async () => {
    const { cwd } = makeDeployment();
    const script = path.join(cwd, 'ok.sh');
    fs.writeFileSync(script, '#!/bin/bash\necho ADAPTER_OK\n', { mode: 0o755 });

    const out = await runProcessWithTimeout('bash', [script], cwd, 10_000);
    expect(out.exitCode).toBe(0);
    expect(out.stdout).toContain('ADAPTER_OK');
  });
});
