/**
 * Strictly whitelisted command executor for the node daemon.
 *
 * Three commands exist and nothing else can be requested:
 *
 *   host_metrics        — one JSON snapshot of load, memory, disk.
 *   tail_file           — the last N lines of a file under an allowed root.
 *   capture_screen_frame— a screen-frame envelope; headless hosts get a
 *                         diagnostic frame instead of a picture.
 *
 * There is no shell here: every command is a fixed argv array with `shell:
 * false`, and every user-supplied path is resolved and then checked against the
 * allowed roots. A request that names an unknown command is refused rather than
 * guessed at.
 */
import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

/** Directories `tail_file` may read from. */
export const DEFAULT_ALLOWED_ROOTS = ['/var/log', '/opt/ai-town-os/data', '/tmp'] as const;

/** Hard ceiling on how much of a file one request may read. */
const MAX_TAIL_LINES = 500;
const MAX_TAIL_BYTES = 256 * 1024;

/** Timeout for any spawned command. */
const COMMAND_TIMEOUT_MS = 10_000;

export type ExecutorCommand = 'host_metrics' | 'tail_file' | 'capture_screen_frame';

export const ALLOWED_COMMANDS: readonly ExecutorCommand[] = [
  'host_metrics',
  'tail_file',
  'capture_screen_frame',
];

export interface ExecuteInput {
  readonly command: string;
  readonly args?: Record<string, unknown>;
}

export interface ExecuteResult {
  readonly ok: boolean;
  readonly output?: Record<string, unknown>;
  readonly error?: string;
  readonly exitCode: number;
}

export interface ExecutorOptions {
  /** Roots `tail_file` is confined to. */
  readonly allowedRoots?: readonly string[];
  /** Collector for screen frames; absent means the host has no GUI. */
  readonly captureScreen?: () => Promise<{ mime: string; data: string } | null>;
}

function runFile(command: string, args: readonly string[]): Promise<{ code: number; out: string }> {
  return new Promise((resolve) => {
    execFile(
      command,
      [...args],
      { timeout: COMMAND_TIMEOUT_MS, shell: false, maxBuffer: MAX_TAIL_BYTES },
      (err, stdout, stderr) => {
        const code = err ? ((err as { code?: number }).code ?? 1) : 0;
        resolve({ code, out: code === 0 ? stdout : stderr || String(err) });
      },
    );
  });
}

/** True when `candidate` resolves inside one of `roots`. */
export function isInsideRoots(candidate: string, roots: readonly string[]): boolean {
  const resolved = path.resolve(candidate);
  for (const root of roots) {
    const base = path.resolve(root);
    if (resolved === base) return true;
    if (resolved.startsWith(base + path.sep)) return true;
  }
  return false;
}

/** Rejects anything that is not a positive integer within range. */
function readLineCount(raw: unknown): number {
  const value = typeof raw === 'number' ? raw : Number(raw);
  if (!Number.isInteger(value) || value < 1) return 50;
  return Math.min(MAX_TAIL_LINES, value);
}

export class NodeDaemonExecutor {
  private readonly roots: readonly string[];

  constructor(private readonly options: ExecutorOptions = {}) {
    this.roots = options.allowedRoots ?? DEFAULT_ALLOWED_ROOTS;
  }

  /** Runs one whitelisted command. Never throws: failures come back as results. */
  async execute(input: ExecuteInput): Promise<ExecuteResult> {
    if (!ALLOWED_COMMANDS.includes(input.command as ExecutorCommand)) {
      return {
        ok: false,
        exitCode: 1,
        error: 'COMMAND_NOT_ALLOWED: ' + input.command.slice(0, 60),
      };
    }

    switch (input.command as ExecutorCommand) {
      case 'host_metrics':
        return this.hostMetrics();
      case 'tail_file':
        return this.tailFile(input.args ?? {});
      case 'capture_screen_frame':
        return this.captureScreen();
    }
  }

  private async hostMetrics(): Promise<ExecuteResult> {
    const [loadRes, memRes, diskRes] = await Promise.all([
      runFile('uptime', ['-p']),
      runFile('free', ['-b']),
      runFile('df', ['-Pk', '/']),
    ]);

    return {
      ok: true,
      exitCode: 0,
      output: {
        cpuCount: os.cpus().length,
        loadAverage: os.loadavg(),
        uptimeSeconds: Math.round(os.uptime()),
        uptimeHuman: loadRes.out.trim(),
        totalMemBytes: os.totalmem(),
        freeMemBytes: os.freemem(),
        memoryDetail: memRes.out.trim().slice(0, 2000),
        diskDetail: diskRes.out.trim().slice(0, 1000),
        platform: os.platform(),
        release: os.release(),
        collectedAt: new Date().toISOString(),
      },
    };
  }

  private async tailFile(args: Record<string, unknown>): Promise<ExecuteResult> {
    const target = typeof args['path'] === 'string' ? args['path'] : '';
    if (!target) {
      return { ok: false, exitCode: 1, error: 'MISSING_PATH' };
    }

    const resolved = path.resolve(target);
    if (!isInsideRoots(resolved, this.roots)) {
      return {
        ok: false,
        exitCode: 1,
        error: 'PATH_NOT_ALLOWED: ' + resolved.slice(0, 120),
      };
    }

    const lines = readLineCount(args['lines']);
    const tailed = await runFile('tail', ['-n', String(lines), resolved]);
    if (tailed.code !== 0) {
      return { ok: false, exitCode: tailed.code, error: tailed.out.slice(0, 300) };
    }
    return {
      ok: true,
      exitCode: 0,
      output: {
        path: resolved,
        lines,
        content: tailed.out.slice(0, MAX_TAIL_BYTES),
      },
    };
  }

  private async captureScreen(): Promise<ExecuteResult> {
    if (!this.options.captureScreen) {
      // Headless: report why there is no picture instead of inventing one.
      const stat = await fs.stat('/').catch(() => null);
      return {
        ok: true,
        exitCode: 0,
        output: {
          headless: true,
          reason: 'no capture backend on this host',
          frame: null,
          hostRoot: stat ? 'present' : 'unknown',
          collectedAt: new Date().toISOString(),
        },
      };
    }

    try {
      const frame = await this.options.captureScreen();
      return {
        ok: true,
        exitCode: 0,
        output: {
          headless: frame === null,
          frame: frame === null ? null : { mime: frame.mime, data: frame.data },
          collectedAt: new Date().toISOString(),
        },
      };
    } catch (err) {
      return {
        ok: false,
        exitCode: 1,
        error: err instanceof Error ? err.message : 'capture failed',
      };
    }
  }
}
