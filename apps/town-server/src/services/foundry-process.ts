/**
 * Runs a generated adapter for the smoke test.
 *
 * Four rules, each about a bug this path has to not repeat:
 *
 *   * argv only, `shell: false` — a generated file name must never be able to become
 *     a shell command
 *   * the environment is built by `buildCleanSubprocessEnv`, so PATH is derived and no
 *     secret is inherited; the old hardcoded `/usr/local/bin:/usr/bin:/bin` did not even
 *     contain the Node this server runs on
 *   * on Linux the command runs inside `bwrap`: the adapter is code the authoring model
 *     assembled from an arbitrary repository, and this is where it first executes
 *   * output is bounded: a runaway adapter printing megabytes must not fill memory
 *     before its timeout fires
 */
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

import { buildBwrapArgs, buildCleanSubprocessEnv } from '@ai-town/zone-runtime';

export interface ProcessOutcome {
  readonly exitCode: number | null;
  readonly stdout: string;
  readonly stderr: string;
}

/** Cap on captured stdout; longer output keeps only the tail. */
const MAX_STDOUT = 200_000;
/** Cap on captured stderr. */
const MAX_STDERR = 100_000;

/** bwrap on this host, or null when there is none. */
function resolveBwrapBin(): string | null {
  for (const candidate of ['/usr/bin/bwrap', '/usr/local/bin/bwrap']) {
    try {
      fs.accessSync(candidate, fs.constants.X_OK);
      return candidate;
    } catch {
      // Try the next one.
    }
  }
  const probe = spawnSync('bwrap', ['--version'], { encoding: 'utf8' });
  return probe.status === 0 ? 'bwrap' : null;
}

/**
 * The (bin, argv) pair to actually spawn.
 *
 * On Linux the adapter runs under bwrap with the deployment's credentials masked; the
 * deployment root is derived from the working directory (`<root>/zones-workspaces/...`)
 * so a clone anywhere masks its own files. Off Linux, or on a host without bwrap, the
 * command runs directly — the foundry has to work on a developer's machine, and the
 * clean env still applies there.
 */
function resolveLaunch(
  bin: string,
  args: readonly string[],
  cwd: string,
): { bin: string; args: readonly string[] } {
  if (process.platform !== 'linux') return { bin, args };
  const bwrapBin = resolveBwrapBin();
  if (bwrapBin === null) return { bin, args };

  /*
   * `<root>/data/zones-workspaces/zone.foundry/tasks/<task>/<slug>` — four levels up is
   * `<root>/data`, five is the deployment root. Walk until a directory that holds a
   * `data` child appears, which is stable even if the layout shifts.
   */
  let cursor = path.resolve(cwd);
  let deploymentRoot = path.resolve(cwd);
  for (let i = 0; i < 6; i += 1) {
    const parent = path.dirname(cursor);
    if (parent === cursor) break;
    cursor = parent;
    try {
      if (fs.statSync(path.join(cursor, 'data')).isDirectory()) {
        deploymentRoot = cursor;
        break;
      }
    } catch {
      // Keep walking up.
    }
  }

  const bwrapArgs = buildBwrapArgs(bin, [...args], {
    enabled: true,
    bwrapBin,
    taskWorkspaceDir: path.resolve(cwd),
    deploymentRoot,
  });
  return { bin: bwrapBin, args: bwrapArgs };
}

/** Runs one process with a hard timeout and returns its captured output. */
export function runProcessWithTimeout(
  bin: string,
  args: readonly string[],
  cwd: string,
  timeoutMs: number,
): Promise<ProcessOutcome> {
  return new Promise((resolve) => {
    let child;
    try {
      const env = {
        ...buildCleanSubprocessEnv({ taskHomeDir: cwd }),
        PYTHONDONTWRITEBYTECODE: '1',
      };
      const launch = resolveLaunch(bin, args, cwd);
      child = spawn(launch.bin, [...launch.args], { cwd, shell: false, env });
    } catch (err) {
      resolve({
        exitCode: null,
        stdout: '',
        stderr: err instanceof Error ? err.message : String(err),
      });
      return;
    }

    let stdout = '';
    let stderr = '';
    let settled = false;

    const finish = (exitCode: number | null): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ exitCode, stdout, stderr });
    };

    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      stitch('timed out after ' + String(timeoutMs) + 'ms');
      finish(null);
    }, timeoutMs);

    function stitch(note: string): void {
      stderr = (stderr + '\n[' + note + ']').slice(-MAX_STDERR);
    }

    child.stdout.on('data', (chunk: Buffer) => {
      stdout += chunk.toString('utf8');
      if (stdout.length > MAX_STDOUT) stdout = stdout.slice(-MAX_STDOUT / 2);
    });
    child.stderr.on('data', (chunk: Buffer) => {
      stderr += chunk.toString('utf8');
      if (stderr.length > MAX_STDERR) stderr = stderr.slice(-MAX_STDERR / 2);
    });
    child.on('error', (err) => {
      stitch(err.message);
      finish(null);
    });
    child.on('close', (code) => finish(code));
  });
}
