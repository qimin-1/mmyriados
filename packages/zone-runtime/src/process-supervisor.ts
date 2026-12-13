import { spawn, type ChildProcess } from 'node:child_process';
import {
  type AdapterType,
  type LifecycleMode,
  cfg,
} from '@ai-town/shared-types';
import { buildCleanSubprocessEnv, type BuildCleanSubprocessEnvOptions } from './clean-env.js';
import { killProcessTree } from './process-tree.js';
import {
  allocateEphemeralLoopbackPort,
  buildBwrapArgs,
  defaultHostRamUsageRatio,
  selectLruZonesForEviction,
  type BwrapSandboxOptions,
  type EvictionCandidate,
  type LruEvictionPolicy,
} from './sandbox-utils.js';

export {
  allocateEphemeralLoopbackPort,
  buildBwrapArgs,
  defaultHostRamUsageRatio,
  selectLruZonesForEviction,
  type BwrapSandboxOptions,
  type EvictionCandidate,
  type LruEvictionPolicy,
};

export interface ZoneProcessSpec {
  readonly zoneId: string;
  readonly adapterType: Extract<AdapterType, 'LOCAL_CLI_PTY' | 'LOCAL_HTTP_SERVICE'>;
  readonly lifecycleMode: LifecycleMode;
  readonly bin: string;
  readonly args: readonly string[];
  readonly cwd: string;
  readonly envOptions: BuildCleanSubprocessEnvOptions;
  readonly bwrap?: BwrapSandboxOptions;
  readonly idleSleepSec?: number;
  readonly healthPath?: string;
  readonly startupTimeoutMs?: number;
}

export interface AwakeZoneRecord {
  readonly zoneId: string;
  readonly adapterType: 'LOCAL_CLI_PTY' | 'LOCAL_HTTP_SERVICE';
  readonly lifecycleMode: LifecycleMode;
  readonly pid: number | undefined;
  readonly port?: number;
  readonly baseUrl?: string;
  readonly startedAt: number;
  lastUsedAt: number;
  activeLeases: number;
}

export interface ProcessSupervisorOptions {
  readonly maxConcurrentAwakeZones?: number;
  readonly hostRamEvictRatio?: number;
  readonly defaultIdleSleepSec?: number;
  readonly getMemoryUsageRatio?: () => number;
  readonly onZoneSlept?: (zoneId: string, reason: 'IDLE_TIMEOUT' | 'LRU_EVICTION' | 'STOPPED') => void;
  readonly onAsyncJobExit?: (zoneId: string, jobId: string, exitCode: number | null, stdoutTail: string) => void;
}

interface ManagedProcessEntry {
  record: AwakeZoneRecord;
  child: ChildProcess;
  idleTimer: NodeJS.Timeout | null;
  idleSleepSec: number;
  stdoutBuffer: string;
}

export class ProcessSupervisor {
  private readonly zones = new Map<string, ManagedProcessEntry>();
  private readonly maxConcurrentAwakeZones: number;
  private readonly hostRamEvictRatio: number;
  private readonly defaultIdleSleepSec: number;
  private readonly getMemoryUsageRatio: () => number;
  private readonly onZoneSlept?: ProcessSupervisorOptions['onZoneSlept'];
  private readonly onAsyncJobExit?: ProcessSupervisorOptions['onAsyncJobExit'];

  constructor(options: ProcessSupervisorOptions = {}) {
    this.maxConcurrentAwakeZones =
      options.maxConcurrentAwakeZones ??
      cfg('runtime.max_concurrent_awake_zones');
    this.hostRamEvictRatio =
      options.hostRamEvictRatio ??
      cfg('runtime.host_ram_evict_ratio');
    this.defaultIdleSleepSec =
      options.defaultIdleSleepSec ??
      cfg('runtime.default_idle_sleep_sec');
    this.getMemoryUsageRatio = options.getMemoryUsageRatio ?? defaultHostRamUsageRatio;
    this.onZoneSlept = options.onZoneSlept;
    this.onAsyncJobExit = options.onAsyncJobExit;
  }

  getAwakeZones(): AwakeZoneRecord[] {
    return Array.from(this.zones.values(), (e) => ({ ...e.record }));
  }

  getZoneRecord(zoneId: string): AwakeZoneRecord | undefined {
    const entry = this.zones.get(zoneId);
    return entry ? { ...entry.record } : undefined;
  }

  touchZone(zoneId: string): void {
    const entry = this.zones.get(zoneId);
    if (!entry) return;
    entry.record.lastUsedAt = Date.now();
    this.resetIdleTimer(zoneId);
  }

  incrementLease(zoneId: string): void {
    const entry = this.zones.get(zoneId);
    if (!entry) return;
    entry.record.activeLeases += 1;
    entry.record.lastUsedAt = Date.now();
    this.clearIdleTimer(entry);
  }

  decrementLease(zoneId: string): void {
    const entry = this.zones.get(zoneId);
    if (!entry) return;
    entry.record.activeLeases = Math.max(0, entry.record.activeLeases - 1);
    entry.record.lastUsedAt = Date.now();
    if (entry.record.activeLeases === 0) {
      this.resetIdleTimer(zoneId);
    }
  }

  async evictLruIfNeeded(reserveSlots = 1): Promise<string[]> {
    const candidates: EvictionCandidate[] = Array.from(this.zones.values(), (e) => ({
      zoneId: e.record.zoneId,
      lifecycleMode: e.record.lifecycleMode,
      lastUsedAt: e.record.lastUsedAt,
      activeLeases: e.record.activeLeases,
    }));

    const toEvict = selectLruZonesForEviction(candidates, {
      maxConcurrentAwakeZones: this.maxConcurrentAwakeZones,
      hostRamEvictRatio: this.hostRamEvictRatio,
      currentRamRatio: this.getMemoryUsageRatio(),
      reserveSlots,
    });

    const evicted: string[] = [];
    for (const target of toEvict) {
      await this.stopZone(target.zoneId, 'LRU_EVICTION');
      evicted.push(target.zoneId);
    }
    return evicted;
  }

  async ensureZoneAwake(spec: ZoneProcessSpec): Promise<AwakeZoneRecord> {
    const existing = this.zones.get(spec.zoneId);
    if (existing && !existing.child.killed && existing.child.exitCode === null) {
      this.touchZone(spec.zoneId);
      return { ...existing.record };
    }

    await this.evictLruIfNeeded(1);

    let boundPort: number | undefined;
    let extraVars = spec.envOptions.extraAllowlistedVars
      ? { ...spec.envOptions.extraAllowlistedVars }
      : {};

    if (spec.adapterType === 'LOCAL_HTTP_SERVICE') {
      boundPort = await allocateEphemeralLoopbackPort();
      extraVars = {
        ...extraVars,
        HOST: '127.0.0.1',
        PORT: String(boundPort),
      };
    }

    const cleanEnv = buildCleanSubprocessEnv({
      ...spec.envOptions,
      extraAllowlistedVars: extraVars,
    });

    let spawnBin = spec.bin;
    let spawnArgs = [...spec.args];
    if (spec.bwrap?.enabled) {
      spawnBin = spec.bwrap.bwrapBin ?? 'bwrap';
      spawnArgs = buildBwrapArgs(spec.bin, spec.args, spec.bwrap);
    }

    const child = spawn(spawnBin, spawnArgs, {
      shell: false,
      cwd: spec.cwd,
      env: cleanEnv,
      stdio: ['pipe', 'pipe', 'pipe'],
    });

    /*
     * A spawn failure (ENOENT for a missing bin, EACCES for a non-executable one)
     * arrives as an `'error'` event, and an EventEmitter without a listener turns it
     * into an uncaught exception — that killed the whole town server, not just the
     * zone. Log it and let the health wait fail on its own deadline; the zone is
     * removed from the map by the caller's error path.
     */
    child.once('error', (err: Error) => {
      console.error(`[supervisor] spawn failed for ${spec.zoneId}: ${err.message}`);
    });

    const now = Date.now();
    const record: AwakeZoneRecord = {
      zoneId: spec.zoneId,
      adapterType: spec.adapterType,
      lifecycleMode: spec.lifecycleMode,
      pid: child.pid,
      port: boundPort,
      baseUrl: boundPort !== undefined ? `http://127.0.0.1:${boundPort}` : undefined,
      startedAt: now,
      lastUsedAt: now,
      activeLeases: 0,
    };

    const entry: ManagedProcessEntry = {
      record,
      child,
      idleTimer: null,
      idleSleepSec: spec.idleSleepSec ?? this.defaultIdleSleepSec,
      stdoutBuffer: '',
    };

    child.stdout?.on('data', (chunk: Buffer) => {
      entry.stdoutBuffer = (entry.stdoutBuffer + chunk.toString('utf8')).slice(-32768);
    });

    child.once('exit', () => {
      this.clearIdleTimer(entry);
      if (this.zones.get(spec.zoneId) === entry) {
        this.zones.delete(spec.zoneId);
      }
    });

    this.zones.set(spec.zoneId, entry);
    this.resetIdleTimer(spec.zoneId);

    if (spec.adapterType === 'LOCAL_HTTP_SERVICE' && boundPort !== undefined && spec.healthPath) {
      await this.waitForHttpHealth(
        `http://127.0.0.1:${boundPort}${spec.healthPath}`,
        spec.startupTimeoutMs ?? 10_000,
      );
    }

    return { ...record };
  }

  /**
   * Executes a one-shot CLI invocation via LOCAL_CLI_PTY style spawn with shell: false and cleanEnv.
   */
  async runCliTask(options: {
    zoneId: string;
    jobId?: string;
    bin: string;
    args: readonly string[];
    cwd: string;
    envOptions: BuildCleanSubprocessEnvOptions;
    bwrap?: BwrapSandboxOptions;
    timeoutMs?: number;
    asyncBackground?: boolean;
  }): Promise<{ ok: boolean; exitCode: number | null; stdout: string; stderr: string; jobId?: string }> {
    const cleanEnv = buildCleanSubprocessEnv(options.envOptions);
    let spawnBin = options.bin;
    let spawnArgs = [...options.args];
    if (options.bwrap?.enabled) {
      spawnBin = options.bwrap.bwrapBin ?? 'bwrap';
      spawnArgs = buildBwrapArgs(options.bin, options.args, options.bwrap);
    }

    const child = spawn(spawnBin, spawnArgs, {
      shell: false,
      cwd: options.cwd,
      env: cleanEnv,
      stdio: ['pipe', 'pipe', 'pipe'],
    });

    /*
     * Same reason as the long-lived spawn above: without an `'error'` listener a
     * missing/non-executable bin raises an uncaught exception and takes the server
     * down. The background path has no promise to reject, so it only reports.
     */
    child.once('error', (err: Error) => {
      console.error('[supervisor] background spawn failed: ' + err.message);
    });

    if (options.asyncBackground && options.jobId) {
      let tail = '';
      child.stdout?.on('data', (d: Buffer) => {
        tail = (tail + d.toString('utf8')).slice(-8192);
      });
      child.once('exit', (code) => {
        this.onAsyncJobExit?.(options.zoneId, options.jobId!, code, tail);
      });
      return { ok: true, exitCode: null, stdout: '', stderr: '', jobId: options.jobId };
    }

    return new Promise((resolve, reject) => {
      let stdout = '';
      let stderr = '';
      let timedOut = false;

      /*
       * The timeout has to take the process tree, not just the direct child.
       *
       * A CLI that ignores SIGTERM used to hang this promise forever, and its
       * grandchildren kept the ports and file locks (the next start then failed with
       * EADDRINUSE that nothing explained). `killProcessTree` escalates to SIGKILL.
       */
      const timer = options.timeoutMs
        ? setTimeout(() => {
            timedOut = true;
            void killProcessTree(child, { graceMs: 2000 }).catch(() => undefined);
          }, options.timeoutMs)
        : null;

      child.stdout?.on('data', (d: Buffer) => {
        stdout += d.toString('utf8');
      });
      child.stderr?.on('data', (d: Buffer) => {
        stderr += d.toString('utf8');
      });
      child.once('error', (err) => {
        if (timer) clearTimeout(timer);
        reject(err);
      });
      child.once('exit', (code) => {
        if (timer) clearTimeout(timer);
        resolve({
          ok: !timedOut && code === 0,
          exitCode: code,
          stdout,
          stderr: timedOut ? `${stderr}\n[ProcessSupervisor] Timed out` : stderr,
        });
      });
    });
  }

  /**
   * Invokes a LOCAL_HTTP_SERVICE tool strictly against 127.0.0.1:<ephemeralPort>.
   */
  async invokeLocalHttpTool(
    zoneId: string,
    method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE',
    httpPath: string,
    payload?: unknown,
  ): Promise<{ status: number; bodyText: string }> {
    const entry = this.zones.get(zoneId);
    if (!entry || entry.record.port === undefined) {
      throw new Error(`Zone "${zoneId}" is not awake as LOCAL_HTTP_SERVICE`);
    }
    this.touchZone(zoneId);
    const normalizedPath = httpPath.startsWith('/') ? httpPath : `/${httpPath}`;
    const url = `http://127.0.0.1:${entry.record.port}${normalizedPath}`;
    /*
     * A zone that accepts the connection and never finishes the body pinned this request
     * until the model's own budget ran out — every other outbound call in the codebase has a
     * timeout, and this one, reachable from an agent tool call, did not.
     */
    const response = await fetch(url, {
      method,
      headers: payload !== undefined ? { 'content-type': 'application/json' } : undefined,
      body: payload !== undefined && method !== 'GET' ? JSON.stringify(payload) : undefined,
      signal: AbortSignal.timeout(30_000),
    });
    const bodyText = await response.text();
    return { status: response.status, bodyText };
  }

  async stopZone(
    zoneId: string,
    reason: 'IDLE_TIMEOUT' | 'LRU_EVICTION' | 'STOPPED' = 'STOPPED',
  ): Promise<void> {
    const entry = this.zones.get(zoneId);
    if (!entry) return;
    this.clearIdleTimer(entry);
    this.zones.delete(zoneId);

    /*
     * Signal the whole tree, not just the parent.
     *
     * A zone adapter is typically a shell that started an interpreter; killing
     * only the shell leaves the interpreter holding the port and the file locks,
     * and the next start fails with EADDRINUSE that nothing explains.
     * `killProcessTree` takes the group on POSIX and `taskkill /T /F` on Windows.
     */
    await killProcessTree(entry.child, { graceMs: 3000 });

    this.onZoneSlept?.(zoneId, reason);
  }

  async shutdownAll(): Promise<void> {
    const ids = Array.from(this.zones.keys());
    for (const id of ids) {
      await this.stopZone(id, 'STOPPED');
    }
  }

  private clearIdleTimer(entry: ManagedProcessEntry): void {
    if (entry.idleTimer) {
      clearTimeout(entry.idleTimer);
      entry.idleTimer = null;
    }
  }

  private resetIdleTimer(zoneId: string): void {
    const entry = this.zones.get(zoneId);
    if (!entry) return;
    this.clearIdleTimer(entry);
    if (entry.record.lifecycleMode === 'ALWAYS_ON' || entry.record.activeLeases > 0) {
      return;
    }
    const delayMs = Math.max(1000, entry.idleSleepSec * 1000);
    entry.idleTimer = setTimeout(() => {
      void this.stopZone(zoneId, 'IDLE_TIMEOUT');
    }, delayMs);
    entry.idleTimer.unref();
  }

  private async waitForHttpHealth(url: string, timeoutMs: number): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      try {
        const res = await fetch(url);
        if (res.ok) return;
      } catch {
        // retry until deadline
      }
      await new Promise((r) => setTimeout(r, 100));
    }
    throw new Error(`LOCAL_HTTP_SERVICE health check timed out at ${url}`);
  }
}
