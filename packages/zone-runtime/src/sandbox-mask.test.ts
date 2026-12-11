/**
 * Gap 1 — a sandboxed zone must not be able to read the town's credentials.
 *
 * `buildBwrapArgs` mounts the whole root `--ro-bind / /` so the interpreter and its
 * libraries resolve. Read-only is not the same as unreadable: `.env` (master key,
 * session secret, HMAC secret, upstream API keys) and `data/vault.enc` (the credential
 * vault) stayed readable, and a `LOCAL_HTTP_SERVICE` zone is a package the foundry
 * assembled from an arbitrary repository.
 *
 * Three assertions here:
 *   1. the argv carries `--unshare-pid`;
 *   2. every credential file present in the deployment has a `--ro-bind /dev/null <path>`;
 *   3. an actual bwrap run cannot read those files — empty output, not an error the
 *      zone package could mistake for something else.
 *
 * The third one is the only one that proves the masking works rather than that it was
 * requested.
 */
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import { buildBwrapArgs, defaultMaskPaths } from './sandbox-utils.js';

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

/** A deployment root shaped like the real one, with canary contents in each secret. */
function makeDeployment(): { root: string; workspace: string; secrets: string[] } {
  const root = makeTempDir('zr-deploy-');
  fs.mkdirSync(path.join(root, 'data'), { recursive: true });
  fs.mkdirSync(path.join(root, 'config'), { recursive: true });
  const secrets = [
    path.join(root, '.env'),
    path.join(root, 'data', 'vault.enc'),
    path.join(root, 'data', 'vault.enc.bak'),
    path.join(root, 'config', 'town.bootstrap.yaml'),
  ];
  for (const file of secrets) {
    fs.writeFileSync(file, 'CANARY_SECRET_VALUE_9f3a\n');
  }
  const workspace = makeTempDir('zr-ws-');
  return { root, workspace, secrets };
}

const hasBwrap = spawnSync('bwrap', ['--version'], { encoding: 'utf8' }).status === 0;

describe('the sandbox argv', () => {
  it('gives the zone its own PID namespace', () => {
    const { root, workspace } = makeDeployment();
    const args = buildBwrapArgs('true', [], {
      enabled: true,
      taskWorkspaceDir: workspace,
      deploymentRoot: root,
    });
    expect(args).toContain('--unshare-pid');
  });

  it('binds /dev/null over every credential file that exists', () => {
    const { root, workspace, secrets } = makeDeployment();
    const args = buildBwrapArgs('true', [], {
      enabled: true,
      taskWorkspaceDir: workspace,
      deploymentRoot: root,
    });

    for (const secret of secrets) {
      const at = args.indexOf(secret);
      expect(at, secret).toBeGreaterThanOrEqual(0);
      // The bind source two slots back is what decides the content: /dev/null, not the file.
      expect(args[at - 2], secret).toBe('--ro-bind');
      expect(args[at - 1], secret).toBe('/dev/null');
    }
  });

  it('derives the list from the deployment root instead of hardcoding the real path', () => {
    const { root } = makeDeployment();
    const derived = defaultMaskPaths(root);
    expect(derived).toContain(path.join(root, '.env'));
    expect(derived).toContain(path.join(root, 'data', 'vault.enc'));
    // A clone elsewhere masks its own files, and a file that is absent is not listed:
    // bwrap refuses to start when a bind source is missing.
    expect(derived.some((p) => p.startsWith('/opt/ai-town-os'))).toBe(false);
    const empty = makeTempDir('zr-empty-');
    expect(defaultMaskPaths(empty)).toEqual([]);
  });

  it('de-duplicates an explicit path that is also derived', () => {
    const { root, workspace, secrets } = makeDeployment();
    const args = buildBwrapArgs('true', [], {
      enabled: true,
      taskWorkspaceDir: workspace,
      deploymentRoot: root,
      maskPaths: [secrets[0]!],
    });
    const hits = args.filter((a) => a === secrets[0]).length;
    expect(hits).toBe(1);
  });

  it('masks nothing when no deployment root is given', () => {
    const { workspace } = makeDeployment();
    const args = buildBwrapArgs('true', [], { enabled: true, taskWorkspaceDir: workspace });
    expect(args).not.toContain('/dev/null');
  });
});

describe.skipIf(!hasBwrap)('a real bwrap run', () => {
  it('cannot read the masked credentials', () => {
    const { root, workspace, secrets } = makeDeployment();
    const args = buildBwrapArgs('cat', secrets, {
      enabled: true,
      taskWorkspaceDir: workspace,
      deploymentRoot: root,
    });

    const run = spawnSync('bwrap', args, { encoding: 'utf8' });

    // Reading a masked file yields EOF, so cat exits 0 with nothing on stdout. Either
    // an empty read or a refusal is acceptable; a secret on stdout is not.
    expect(run.stdout).not.toContain('CANARY_SECRET_VALUE');
    expect(run.stderr).not.toContain('CANARY_SECRET_VALUE');
    expect(run.stdout.trim()).toBe('');
  });

  it('still lets the zone read an ordinary file under its workspace', () => {
    const { root, workspace } = makeDeployment();
    const ordinary = path.join(workspace, 'input.txt');
    fs.writeFileSync(ordinary, 'WORKSPACE_VISIBLE\n');

    const args = buildBwrapArgs('cat', [ordinary], {
      enabled: true,
      taskWorkspaceDir: workspace,
      deploymentRoot: root,
    });
    const run = spawnSync('bwrap', args, { encoding: 'utf8' });

    // The masking must not have made the sandbox broadly unreadable.
    expect(run.stdout).toContain('WORKSPACE_VISIBLE');
  });
});
