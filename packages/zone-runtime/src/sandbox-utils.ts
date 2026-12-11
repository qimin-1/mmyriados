import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import type { LifecycleMode } from '@ai-town/shared-types';

export interface BwrapSandboxOptions {
  readonly enabled: boolean;
  readonly bwrapBin?: string;
  readonly taskWorkspaceDir: string;
  readonly depotInDir?: string;
  readonly extraRoBinds?: ReadonlyArray<{ src: string; dest: string }>;
  /**
   * Files bound to `/dev/null` so a zone cannot read them.
   *
   * Read-only is not unreadable: the whole root is mounted `--ro-bind / /` so the
   * interpreter and its libraries resolve, and that included the town's `.env` (master
   * key, session secret, HMAC secret, upstream API keys) and `data/vault.enc`. A zone
   * package assembled from an arbitrary repository could `cat` either one.
   *
   * When omitted the list is derived from `deploymentRoot`; pass an explicit list only
   * to add to it.
   */
  readonly maskPaths?: readonly string[];
  /** Deployment root the default mask list is derived from. */
  readonly deploymentRoot?: string;
}

export interface EvictionCandidate {
  readonly zoneId: string;
  readonly lifecycleMode: LifecycleMode;
  readonly lastUsedAt: number;
  readonly activeLeases: number;
}

export interface LruEvictionPolicy {
  readonly maxConcurrentAwakeZones: number;
  readonly hostRamEvictRatio: number;
  readonly currentRamRatio: number;
  /** Number of new slots needed (usually 1 before starting a new zone). */
  readonly reserveSlots?: number;
}

/**
 * Reads accurate Linux MemAvailable ratio when /proc/meminfo exists, otherwise os.freemem().
 */
export function defaultHostRamUsageRatio(): number {
  try {
    if (process.platform === 'linux' && fs.existsSync('/proc/meminfo')) {
      const text = fs.readFileSync('/proc/meminfo', 'utf8');
      const totalMatch = /^MemTotal:\s+(\d+)\s+kB$/m.exec(text);
      const availMatch = /^MemAvailable:\s+(\d+)\s+kB$/m.exec(text);
      if (totalMatch && availMatch) {
        const total = Number(totalMatch[1]);
        const avail = Number(availMatch[1]);
        if (total > 0) {
          return Math.min(1, Math.max(0, (total - avail) / total));
        }
      }
    }
  } catch {
    // fallback below
  }
  const total = os.totalmem();
  const free = os.freemem();
  return total > 0 ? Math.min(1, Math.max(0, (total - free) / total)) : 0;
}

/**
 * Pure deterministic LRU eviction selector: ranks idle (activeLeases === 0, non-ALWAYS_ON)
 * zones by oldest lastUsedAt first when RAM >= 85% or awake count >= maxConcurrentAwakeZones.
 */
export function selectLruZonesForEviction(
  records: readonly EvictionCandidate[],
  policy: LruEvictionPolicy,
): EvictionCandidate[] {
  const reserveSlots = policy.reserveSlots ?? 1;
  const overRam = policy.currentRamRatio >= policy.hostRamEvictRatio;
  const targetMaxBeforeStart = Math.max(0, policy.maxConcurrentAwakeZones - reserveSlots);
  const needCount = Math.max(0, records.length - targetMaxBeforeStart);

  if (!overRam && needCount === 0) {
    return [];
  }

  const evictable = records
    .filter((r) => r.activeLeases === 0 && r.lifecycleMode !== 'ALWAYS_ON')
    .sort((a, b) => a.lastUsedAt - b.lastUsedAt);

  if (overRam) {
    const count = Math.max(1, needCount);
    return evictable.slice(0, count);
  }

  return evictable.slice(0, needCount);
}

/**
 * Builds deterministic bwrap argv: --ro-bind root, rw task workspace, and --ro-bind /depot_in.
 *
 * The `/depot_in` mount point must already exist **on the host** before bwrap
 * starts. bwrap builds the sandbox from an empty tree and the very first
 * `--ro-bind / /` makes the root read-only, so it cannot create the directory
 * itself; `--dir` / `--tmpfs` fail the same way once the read-only root is in
 * place (verified against bwrap 0.11.1). `prepareDepotMountPoint()` is what
 * creates it, and a caller that could not create it must omit `depotInDir`.
 */
/**
 * The credential files a sandboxed zone must not be able to read.
 *
 * Derived from the deployment root rather than hardcoded so a clone anywhere masks its
 * own files. Each path is checked for existence at call time: bwrap refuses to start
 * when a bind source is missing, and a missing mask would fail the whole zone rather
 * than mask nothing.
 */
export function defaultMaskPaths(deploymentRoot: string): string[] {
  const root = path.resolve(deploymentRoot);
  const candidates = [
    path.join(root, '.env'),
    path.join(root, '.env.local'),
    path.join(root, '.env.production'),
    path.join(root, 'data', 'vault.enc'),
    path.join(root, 'data', 'vault.enc.bak'),
    path.join(root, 'config', 'town.bootstrap.yaml'),
  ];
  return candidates.filter((p) => {
    try {
      fs.accessSync(p, fs.constants.F_OK);
      return true;
    } catch {
      return false;
    }
  });
}

/** The paths this sandbox will mask, in a stable order. */
function resolveMaskPaths(sandbox: BwrapSandboxOptions): string[] {
  const explicit = sandbox.maskPaths ?? [];
  const derived = sandbox.deploymentRoot ? defaultMaskPaths(sandbox.deploymentRoot) : [];
  // De-duplicate: an explicit entry that is also derived should bind once.
  return [...new Set([...explicit, ...derived].map((p) => path.resolve(p)))];
}

export function buildBwrapArgs(
  bin: string,
  args: readonly string[],
  sandbox: BwrapSandboxOptions,
): string[] {
  const bwrapArgs: string[] = [
    '--ro-bind',
    '/',
    '/',
    '--dev',
    '/dev',
    '--proc',
    '/proc',
    /*
     * A zone gets its own PID namespace: without it, a zone could enumerate and signal
     * the town's processes, which makes every other boundary advisory.
     */
    '--unshare-pid',
  ];

  /*
   * Credentials are masked, not merely read-only.
   *
   * The root bind above is what makes the interpreter resolvable, and it also made
   * `.env` and `data/vault.enc` readable by any zone package. Binding `/dev/null` over
   * each path leaves the name in place (a program probing for it behaves normally) while
   * every read returns EOF.
   */
  for (const secretPath of resolveMaskPaths(sandbox)) {
    bwrapArgs.push('--ro-bind', '/dev/null', secretPath);
  }

  bwrapArgs.push(
    '--bind',
    path.resolve(sandbox.taskWorkspaceDir),
    path.resolve(sandbox.taskWorkspaceDir),
  );

  if (sandbox.depotInDir) {
    bwrapArgs.push('--ro-bind', path.resolve(sandbox.depotInDir), '/depot_in');
  }

  for (const bind of sandbox.extraRoBinds ?? []) {
    bwrapArgs.push('--ro-bind', path.resolve(bind.src), bind.dest);
  }

  bwrapArgs.push('--die-with-parent', '--', bin, ...args);
  return bwrapArgs;
}

/**
 * Ensures the container mount point exists on the host.
 *
 * Returns false when it cannot be created (unprivileged process, read-only root
 * filesystem, a foreign platform). A caller that gets false must skip the
 * `/depot_in` bind: bwrap would otherwise refuse to start, and the tool would
 * report a sandbox failure as if it were its own.
 */
export function prepareDepotMountPoint(hostPath = '/depot_in'): boolean {
  try {
    fs.mkdirSync(hostPath, { recursive: true, mode: 0o755 });
    return fs.statSync(hostPath).isDirectory();
  } catch {
    return false;
  }
}

export async function allocateEphemeralLoopbackPort(): Promise<number> {
  return new Promise<number>((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      if (addr && typeof addr === 'object') {
        const port = addr.port;
        srv.close((closeErr) => (closeErr ? reject(closeErr) : resolve(port)));
      } else {
        srv.close(() => reject(new Error('Failed to resolve ephemeral loopback port')));
      }
    });
  });
}
