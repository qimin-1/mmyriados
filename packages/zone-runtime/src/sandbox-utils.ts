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
 */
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
    '--bind',
    path.resolve(sandbox.taskWorkspaceDir),
    path.resolve(sandbox.taskWorkspaceDir),
  ];

  if (sandbox.depotInDir) {
    bwrapArgs.push('--ro-bind', path.resolve(sandbox.depotInDir), '/depot_in');
  }

  if (sandbox.extraRoBinds) {
    for (const bind of sandbox.extraRoBinds) {
      bwrapArgs.push('--ro-bind', path.resolve(bind.src), bind.dest);
    }
  }

  bwrapArgs.push('--die-with-parent', '--', bin, ...args);
  return bwrapArgs;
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
