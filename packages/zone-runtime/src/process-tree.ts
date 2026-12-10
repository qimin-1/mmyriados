/**
 * Killing a child and everything it spawned, on any platform.
 *
 * `child.kill()` signals one process. A zone adapter is often a shell that
 * started an interpreter which started a worker, so signalling only the parent
 * leaves grandchildren holding the port and the file locks — the next start then
 * fails with EADDRINUSE and nothing explains why.
 *
 * Two paths, because neither works everywhere:
 *
 *   * Windows: `taskkill /pid <pid> /T /F` walks the tree; the API offers no
 *     negative pid and no group to signal.
 *   * POSIX: the descendants are read from `/proc` (Linux) or `pgrep -P`
 *     (BSD/macOS) and signalled leaves first. A process group would be simpler,
 *     but it only exists when the child was spawned `detached`, and a supervisor
 *     that must spawn a configured binary cannot rely on that. Walking the tree
 *     works for both shapes.
 *
 * Everything is argv-only with `shell: false`; a pid is a number and can never
 * become a command fragment.
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import { execFileSync } from 'node:child_process';

/** How long to wait after SIGTERM before forcing the kill. */
export const DEFAULT_GRACE_MS = 3_000;

/** True when negative-pid process groups exist on this platform. */
export function supportsProcessGroups(platform: NodeJS.Platform = process.platform): boolean {
  return platform !== 'win32';
}

export interface KillResult {
  readonly method: 'taskkill' | 'tree' | 'group' | 'pid' | 'already-exited';
  readonly forced: boolean;
  /** How many processes were signalled, including the direct child. */
  readonly signalled: number;
}

/** Minimal child surface this helper needs. */
export interface KillableChild {
  readonly pid?: number;
  readonly exitCode: number | null;
  readonly killed: boolean;
  kill(signal?: NodeJS.Signals | number): boolean;
  once(event: 'exit', listener: () => void): unknown;
}

/**
 * Reads the direct children of a process from `/proc`.
 *
 * `children` exists on Linux 3.5+. It is one file read, which matters: this runs
 * while a zone is being shut down, and an external command per level would add
 * latency to every sleep.
 */
function linuxChildren(pid: number): number[] {
  try {
    const raw = fs.readFileSync(`/proc/${pid}/task/${pid}/children`, 'utf8');
    return raw
      .trim()
      .split(/\s+/)
      .map((s) => Number(s))
      .filter((n) => Number.isInteger(n) && n > 0);
  } catch {
    return [];
  }
}

/** Reads the direct children through `pgrep -P` where `/proc` is absent. */
function pgrepChildren(pid: number): number[] {
  try {
    const out = execFileSync('pgrep', ['-P', String(pid)], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    return out
      .trim()
      .split(/\s+/)
      .map((s) => Number(s))
      .filter((n) => Number.isInteger(n) && n > 0);
  } catch {
    // pgrep exits 1 when there is no match, which is not an error here.
    return [];
  }
}

/** All descendants of `pid`, deepest last. */
export function collectDescendants(
  pid: number,
  options: { readonly platform?: NodeJS.Platform; readonly childrenOf?: (pid: number) => number[] } = {},
): number[] {
  const platform = options.platform ?? process.platform;
  const childrenOf =
    options.childrenOf ??
    (platform === 'linux' ? linuxChildren : platform === 'win32' ? () => [] : pgrepChildren);

  const out: number[] = [];
  const seen = new Set<number>([pid]);
  const walk = (parent: number): void => {
    for (const child of childrenOf(parent)) {
      if (seen.has(child)) continue;
      seen.add(child);
      // Depth first, so a grandchild is recorded before its parent and the leaf
      // signal order is correct when the array is reversed later.
      walk(child);
      out.push(child);
    }
  };
  walk(pid);
  return out;
}

/** Sends a signal to one pid, reporting whether the process existed. */
function signalPid(pid: number, signal: NodeJS.Signals | number): boolean {
  try {
    process.kill(pid, signal);
    return true;
  } catch {
    return false;
  }
}

/**
 * Signals a whole process tree, escalating after `graceMs`.
 *
 * Resolves when the tree is gone or the force signal has been delivered; it does
 * not reject, because a caller shutting a zone down cannot act on a kill error.
 */
export async function killProcessTree(
  child: KillableChild,
  options: {
    readonly graceMs?: number;
    readonly platform?: NodeJS.Platform;
  } = {},
): Promise<KillResult> {
  const platform = options.platform ?? process.platform;
  const graceMs = options.graceMs ?? DEFAULT_GRACE_MS;
  const pid = child.pid;

  // No pid, or already gone: on POSIX the group id may have been reused, so
  // signalling a dead child is not merely pointless, it is dangerous.
  if (typeof pid !== 'number' || child.exitCode !== null || child.killed) {
    return { method: 'already-exited', forced: false, signalled: 0 };
  }

  if (platform === 'win32') {
    return killWindowsTree(pid, child, graceMs);
  }

  /*
   * The group is tried first: when the child was spawned `detached` it leads its
   * own group and one signal reaches everything. It is not required — a child
   * started without `detached` is not a leader, `-pid` raises ESRCH, and the
   * tree walk below covers that case.
   */
  const groupSignalled = signalPid(-pid, 'SIGTERM');
  const descendants = collectDescendants(pid, { platform });

  // Leaves first: a parent that dies early can leave a child reparented to init,
  // where the pid is no longer reachable from the tree we just read.
  for (const dpid of descendants) signalPid(dpid, 'SIGTERM');
  const directSignalled = child.kill('SIGTERM') || groupSignalled;

  if (!directSignalled && descendants.length === 0) {
    return { method: 'already-exited', forced: false, signalled: 0 };
  }

  /*
   * Wait for the direct child AND the descendants. Waiting only for the parent is
   * what the old code did, and it was wrong twice over: the parent usually dies
   * on SIGTERM within milliseconds while a grandchild keeps the stdio pipes open,
   * so the caller's event loop never drains even though the kill "succeeded".
   */
  const exited = await waitForTree(child, descendants, graceMs);
  if (exited) {
    return {
      method: groupSignalled ? 'group' : 'tree',
      forced: false,
      signalled: descendants.length + 1,
    };
  }

  if (groupSignalled) signalPid(-pid, 'SIGKILL');
  for (const dpid of descendants) signalPid(dpid, 'SIGKILL');
  try {
    child.kill('SIGKILL');
  } catch {
    // ignore
  }

  return {
    method: groupSignalled ? 'group' : 'tree',
    forced: true,
    signalled: descendants.length + 1,
  };
}

/** True when a pid exists and is signalable. */
function isAlive(pid: number): boolean {
  return signalPid(pid, 0);
}

/**
 * Waits until the child has exited and every descendant is gone, or the grace
 * period elapses.
 *
 * Descendants are polled rather than watched: they are not our children, so there
 * is no `exit` event for them — only a liveness check.
 */
function waitForTree(child: KillableChild, descendants: number[], graceMs: number): Promise<boolean> {
  const deadline = Date.now() + graceMs;
  let childExited = child.exitCode !== null;
  const onExit = (): void => {
    childExited = true;
  };
  if (!childExited) child.once('exit', onExit);

  return new Promise<boolean>((resolve) => {
    const tick = (): void => {
      const descendantsGone = descendants.every((pid) => !isAlive(pid));
      if (childExited && descendantsGone) {
        resolve(true);
        return;
      }
      if (Date.now() >= deadline) {
        resolve(false);
        return;
      }
      /*
       * Deliberately not `unref()`ed: this timer is the only handle keeping the
       * loop alive while the caller awaits the promise. Unref'd, Node decides the
       * loop is empty, exits, and the await never settles — which is exactly the
       * "unsettled top-level await" this produced before.
       */
      setTimeout(tick, 50);
    };
    tick();
  });
}

function killWindowsTree(pid: number, child: KillableChild, graceMs: number): Promise<KillResult> {
  return new Promise<KillResult>((resolve) => {
    let settled = false;
    const finish = (result: KillResult): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(result);
    };
    const timer = setTimeout(() => finish({ method: 'taskkill', forced: true, signalled: 1 }), graceMs);
    timer.unref?.();

    const killer = spawn('taskkill', ['/pid', String(pid), '/T', '/F'], {
      shell: false,
      windowsHide: true,
      stdio: 'ignore',
    });
    killer.once('exit', () => finish({ method: 'taskkill', forced: true, signalled: 1 }));
    killer.once('error', () => {
      // taskkill unavailable (minimal image): fall back to the direct signal.
      try {
        child.kill('SIGKILL');
      } catch {
        /* ignore */
      }
      finish({ method: 'pid', forced: true, signalled: 1 });
    });
  });
}
