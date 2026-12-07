/**
 * Samples host telemetry in the flat shape the server schema accepts.
 *
 * The previous version returned a nested `metrics` object; the schema wants
 * `cpuPercent` / `memoryUsedRatio` / … at the top level.
 */
import fs from 'node:fs';
import os from 'node:os';

export interface HostSample {
  cpuPercent: number;
  memoryUsedRatio: number;
  diskUsedRatio: number;
  occurredAt: string;
}

/** Reads the 1-minute load average as a share of the CPU count. */
function cpuPercent(): number {
  const [load1] = os.loadavg();
  const cores = os.cpus().length || 1;
  return Math.min(100, Math.max(0, Math.round(((load1 ?? 0) / cores) * 1000) / 10));
}

/** Reads disk usage of `/` from statfs when available. */
function diskUsedRatio(): number {
  try {
    const stat = fs.statfsSync('/');
    const total = Number(stat.blocks) || 0;
    const free = Number(stat.bfree) || 0;
    if (total <= 0) return 0;
    return Math.round(((total - free) / total) * 1000) / 1000;
  } catch {
    return 0;
  }
}

export function sampleTelemetry(): HostSample {
  const total = os.totalmem() || 1;
  const free = os.freemem();
  return {
    cpuPercent: cpuPercent(),
    memoryUsedRatio: Math.round(((total - free) / total) * 1000) / 1000,
    diskUsedRatio: diskUsedRatio(),
    occurredAt: new Date().toISOString(),
  };
}
