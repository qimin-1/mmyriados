/**
 * Host telemetry sampled without external dependencies.
 *
 * Portable by construction: unknown platforms report nulls rather than throwing,
 * so the daemon still connects on Windows/macOS.
 */
import os from 'node:os';

export interface Telemetry {
  cpuCount: number;
  loadAvg1: number | null;
  memTotalBytes: number;
  memFreeBytes: number;
  uptimeSeconds: number;
  platform: string;
  release: string;
}

export function sampleTelemetry(): Telemetry {
  const cpus = os.cpus();
  const load = os.loadavg();
  return {
    cpuCount: cpus.length,
    // loadavg is 0,0,0 on Windows; report null rather than a misleading zero.
    loadAvg1: process.platform === 'win32' ? null : Number(load[0]!.toFixed(2)),
    memTotalBytes: os.totalmem(),
    memFreeBytes: os.freemem(),
    uptimeSeconds: Math.round(os.uptime()),
    platform: process.platform,
    release: os.release(),
  };
}
