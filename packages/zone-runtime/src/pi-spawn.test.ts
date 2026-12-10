/**
 * Patch 5 acceptance: the launch decision and the process-tree kill.
 *
 * Both are exercised without starting a real agent:
 *
 *   * `resolveNodeEntry` is the decision that keeps `spawn('node', [entry, …])`
 *     working on Windows, where the npm shim is a `.cmd` that a `shell: false`
 *     spawn cannot execute. The fixtures are real files on disk, so a wrong
 *     answer fails here instead of as an ENOENT at runtime.
 *   * `killProcessTree` is checked with a fake child, because the interesting
 *     part is which branch runs per platform and what it does when the process is
 *     already gone — signalling a reused pid is the dangerous case.
 */
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  isJsEntry,
  PiLaunchError,
  resolveNodeEntry,
  spawnPi,
} from './pi-spawn.js';
import { killProcessTree, collectDescendants, supportsProcessGroups } from './process-tree.js';

const tempDirs: string[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'pi-spawn-test-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    await fs.rm(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('patch 5 — resolving the pi entry for a shell-free launch', () => {
  it('accepts a .js path as the entry without touching the filesystem layout', async () => {
    const dir = await makeTempDir();
    const entry = path.join(dir, 'cli.js');
    await fs.writeFile(entry, 'console.log("pi")\n');

    expect(isJsEntry(entry)).toBe(true);
    expect(resolveNodeEntry(entry)).toBe(entry);
    expect(resolveNodeEntry(path.join(dir, 'cli.mjs'))).toBe(path.join(dir, 'cli.mjs'));
    expect(resolveNodeEntry(path.join(dir, 'cli.cjs'))).toBe(path.join(dir, 'cli.cjs'));
  });

  it('accepts an absolute shim whose shebang runs node', async () => {
    const dir = await makeTempDir();
    const shim = path.join(dir, 'pi-shim');
    await fs.writeFile(shim, '#!/usr/bin/env node\nconsole.log("pi")\n', { mode: 0o755 });

    expect(resolveNodeEntry(shim)).toBe(shim);
  });

  it('accepts a shim that names the node binary directly', async () => {
    const dir = await makeTempDir();
    const shim = path.join(dir, 'pi-direct');
    await fs.writeFile(shim, '#!/usr/bin/node\nconsole.log("pi")\n', { mode: 0o755 });

    expect(resolveNodeEntry(shim)).toBe(shim);
  });

  it('rejects a shim that runs a different interpreter', async () => {
    const dir = await makeTempDir();
    const shim = path.join(dir, 'pi-python');
    await fs.writeFile(shim, '#!/usr/bin/env python3\nprint("pi")\n', { mode: 0o755 });

    // Node cannot run this, and spawning it directly is the platform-dependent
    // path the module exists to remove — so it must fail at session start.
    expect(() => resolveNodeEntry(shim)).toThrow(PiLaunchError);
  });

  it('rejects a file with no shebang at all', async () => {
    const dir = await makeTempDir();
    const binary = path.join(dir, 'pi-native');
    await fs.writeFile(binary, '\x7fELF\x02\x01\x01', { mode: 0o755 });

    expect(() => resolveNodeEntry(binary)).toThrow(PiLaunchError);
  });

  it('rejects a bare name that resolves nowhere', () => {
    expect(() => resolveNodeEntry('definitely-not-an-installed-pi-binary')).toThrow(PiLaunchError);
  });

  it('the error names what to install and what to point at', () => {
    try {
      resolveNodeEntry('definitely-not-an-installed-pi-binary');
      throw new Error('expected a throw');
    } catch (err) {
      expect(err).toBeInstanceOf(PiLaunchError);
      const message = (err as Error).message;
      expect(message).toContain('@earendil-works/pi-coding-agent');
      expect(message).toContain('dist/cli.js');
    }
  });

  it('spawnPi surfaces the resolution failure before starting a child', async () => {
    const dir = await makeTempDir();
    const binary = path.join(dir, 'pi-native');
    await fs.writeFile(binary, 'not a script', { mode: 0o755 });

    expect(() =>
      spawnPi({ piBin: binary, modelName: 'town-workhorse', cwd: dir, env: {} }),
    ).toThrow(PiLaunchError);
  });
});

describe('patch 5 — process-tree kill', () => {
  /** Minimal child stand-in: records signals, fires `exit` on request. */
  function fakeChild(
    options: {
      pid?: number;
      noPid?: boolean;
      exitCode?: number | null;
      killed?: boolean;
    } = {},
  ) {
    const listeners: Array<() => void> = [];
    const signals: Array<NodeJS.Signals | number> = [];
    const child = {
      // `noPid` is the real Node shape for a child that never started: undefined.
      pid: options.noPid ? undefined : (options.pid ?? 4321),
      exitCode: options.exitCode ?? null,
      killed: options.killed ?? false,
      kill(signal?: NodeJS.Signals | number): boolean {
        if (signal !== undefined) signals.push(signal);
        return true;
      },
      once(_event: 'exit', listener: () => void): unknown {
        listeners.push(listener);
        return child;
      },
    };
    return {
      child,
      signals,
      emitExit(): void {
        for (const l of listeners) l();
      },
    };
  }

  it('reports already-exited without signalling when the child is gone', async () => {
    const { child, signals } = fakeChild({ exitCode: 0 });
    const result = await killProcessTree(child, { graceMs: 10 });
    expect(result.method).toBe('already-exited');
    expect(result.signalled).toBe(0);
    expect(signals).toEqual([]);
  });

  it('reports already-exited when there is no pid to signal', async () => {
    const { child, signals } = fakeChild({ noPid: true });
    const result = await killProcessTree(child, { graceMs: 10 });
    expect(result.method).toBe('already-exited');
    expect(signals).toEqual([]);
  });

  it('does not treat a killed child as live', async () => {
    const { child } = fakeChild({ killed: true });
    const result = await killProcessTree(child, { graceMs: 10 });
    expect(result.method).toBe('already-exited');
  });

  it('POSIX: SIGTERM first, then SIGKILL only if the grace period elapses', async () => {
    // process.platform cannot be switched, so the POSIX path is asserted through
    // the platform flag the helper accepts.
    const { child, signals, emitExit } = fakeChild();
    const pending = killProcessTree(child, { graceMs: 50, platform: 'linux' });
    emitExit();
    const result = await pending;

    expect(result.forced).toBe(false);
    expect(signals.length).toBeGreaterThanOrEqual(1);
    expect(signals[0]).toBe('SIGTERM');
    expect(signals).not.toContain('SIGKILL');
  });

  it('POSIX: a child that ignores SIGTERM is forced after the grace period', async () => {
    // No real descendants exist for this fake pid, so the poll finds none and the
    // escalation is driven by the direct child never exiting.
    const { child, signals } = fakeChild();
    const result = await killProcessTree(child, { graceMs: 30, platform: 'linux' });

    expect(result.forced).toBe(true);
    expect(signals).toContain('SIGTERM');
    expect(signals).toContain('SIGKILL');
  });

  it('collects grandchildren before their parents', () => {
    // 1 -> 2 -> 3, plus a sibling 4 under 1.
    const tree: Record<number, number[]> = { 1: [2, 4], 2: [3], 3: [], 4: [] };
    const order = collectDescendants(1, {
      platform: 'linux',
      childrenOf: (pid) => tree[pid] ?? [],
    });
    // Depth first with the child pushed after its own subtree: 3 before 2.
    expect(order).toEqual([3, 2, 4]);
  });

  it('never loops on a cyclic child listing', () => {
    const tree: Record<number, number[]> = { 1: [2], 2: [1] };
    const order = collectDescendants(1, {
      platform: 'linux',
      childrenOf: (pid) => tree[pid] ?? [],
    });
    expect(order).toEqual([2]);
  });

  it('Windows needs taskkill, and the helper says so', () => {
    expect(supportsProcessGroups('win32')).toBe(false);
    expect(supportsProcessGroups('linux')).toBe(true);
    expect(supportsProcessGroups('darwin')).toBe(true);
  });

  it('Windows path resolves even when taskkill cannot be spawned', async () => {
    // On a non-Windows host the win32 branch spawns `taskkill`, which fails with
    // ENOENT; the fallback must still settle rather than hang the shutdown.
    const { child } = fakeChild();
    const result = await killProcessTree(child, { graceMs: 200, platform: 'win32' });
    expect(result.forced).toBe(true);
    expect(['taskkill', 'pid']).toContain(result.method);
  });
});
