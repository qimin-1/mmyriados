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

/**
 * Directories `tail_file` may read from, per platform.
 *
 * A Windows host has no `/var/log`, so the Linux list confined `tail_file` to
 * paths that do not exist — every read was refused for being out of bounds
 * rather than for being absent.
 */
export function defaultAllowedRoots(platform: NodeJS.Platform = process.platform): string[] {
  if (platform === 'win32') {
    const roots = ['C:\\ProgramData', 'C:\\Windows\\Logs', os.tmpdir()];
    const localAppData = process.env['LOCALAPPDATA'];
    if (localAppData) roots.push(localAppData);
    return roots;
  }
  return ['/var/log', '/opt/ai-town-os/data', '/tmp'];
}

/** Kept for callers that only ever ran on Linux. */
export const DEFAULT_ALLOWED_ROOTS = ['/var/log', '/opt/ai-town-os/data', '/tmp'] as const;

/** Which device type this host should pair as. */
export function platformDeviceType(platform: NodeJS.Platform = process.platform): 'LINUX_DAEMON' | 'WIN_DAEMON' {
  return platform === 'win32' ? 'WIN_DAEMON' : 'LINUX_DAEMON';
}

/** Human uptime, from Node's own counter so it never depends on a tool. */
export function humanUptime(seconds: number): string {
  const days = Math.floor(seconds / 86_400);
  const hours = Math.floor((seconds % 86_400) / 3_600);
  const minutes = Math.floor((seconds % 3_600) / 60);
  if (days > 0) return `${String(days)}d ${String(hours)}h`;
  if (hours > 0) return `${String(hours)}h ${String(minutes)}m`;
  return `${String(minutes)}m`;
}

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


/**
 * The Windows capture script.
 *
 * It takes no parameters: no path, no coordinate, nothing from a caller. The PNG
 * is written to stdout as base64 and decoded by `defaultCaptureScreen`, so no
 * value has to be interpolated anywhere.
 */
const WIN_CAPTURE_SCRIPT = [
  'Add-Type -AssemblyName System.Windows.Forms,System.Drawing',
  '$b = [System.Windows.Forms.SystemInformation]::VirtualScreen',
  '$bmp = New-Object System.Drawing.Bitmap $b.Width, $b.Height',
  '$g = [System.Drawing.Graphics]::FromImage($bmp)',
  '$g.CopyFromScreen($b.Left, $b.Top, 0, 0, $bmp.Size)',
  '$ms = New-Object System.IO.MemoryStream',
  '$bmp.Save($ms, [System.Drawing.Imaging.ImageFormat]::Png)',
  '[Console]::Out.Write([Convert]::ToBase64String($ms.ToArray()))',
  '$g.Dispose(); $bmp.Dispose(); $ms.Dispose()',
].join('; ');

/**
 * Runs one capture tool whose image goes to stdout, and returns it as base64.
 *
 * `argv` is a literal written at the call site; this helper only decodes what
 * comes back, so it is not a command builder.
 */
function runCapture(command: string, argv: readonly string[]): Promise<string> {
  return new Promise((resolve) => {
    execFile(
      command,
      [...argv],
      { timeout: 15_000, shell: false, windowsHide: true, maxBuffer: 48 * 1024 * 1024, encoding: 'buffer' },
      (err, stdout) => {
        if (err) {
          resolve('');
          return;
        }
        resolve(Buffer.isBuffer(stdout) ? stdout.toString('base64') : '');
      },
    );
  });
}

/**
 * The real screen backend: `grim` then `import` on Linux, PowerShell on Windows.
 *
 * Both tools are asked to write PNG to stdout. A host with neither returns null,
 * which the executor reports as headless-with-reason rather than as an empty
 * frame that looks like a black screen.
 */
export async function defaultCaptureScreen(): Promise<{ mime: string; data: string } | null> {
  if (process.platform === 'win32') {
    const data = await runCapture('powershell', ['-NoProfile', '-STA', '-Command', WIN_CAPTURE_SCRIPT]);
    return data ? { mime: 'image/png', data } : null;
  }
  const grim = await runCapture('grim', ['-']);
  if (grim) return { mime: 'image/png', data: grim };
  const imp = await runCapture('import', ['-window', 'root', 'png:-']);
  if (imp) return { mime: 'image/png', data: imp };
  return null;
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
    this.roots = options.allowedRoots ?? defaultAllowedRoots();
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

  /**
   * One host snapshot, on any platform.
   *
   * Every number Node can answer portably (memory, uptime, cpu count) comes from
   * Node. Only the two details Node cannot give — per-volume free space and a
   * human uptime string — consult a platform tool, and a missing tool yields
   * `null` for that field instead of failing the whole command.
   */
  private async hostMetrics(): Promise<ExecuteResult> {
    const platform = process.platform;
    const disk = await this.diskUsage(platform);
    const uptimeSeconds = Math.round(os.uptime());

    return {
      ok: true,
      exitCode: 0,
      output: {
        cpuCount: os.cpus().length,
        loadAverage: os.loadavg(),
        // Windows always reports [0,0,0]; saying so is better than a fake zero.
        loadAverageSupported: platform !== 'win32',
        uptimeSeconds,
        uptimeHuman: humanUptime(uptimeSeconds),
        totalMemBytes: os.totalmem(),
        freeMemBytes: os.freemem(),
        diskFreeBytes: disk.freeBytes,
        diskTotalBytes: disk.totalBytes,
        diskDetail: disk.detail,
        platform,
        release: os.release(),
        collectedAt: new Date().toISOString(),
      },
    };
  }

  /** Volume usage for the system drive; nulls when the host cannot say. */
  private async diskUsage(
    platform: NodeJS.Platform,
  ): Promise<{ freeBytes: number | null; totalBytes: number | null; detail: string | null }> {
    const target = platform === 'win32' ? `${process.env['SystemDrive'] ?? 'C:'}\\` : '/';
    try {
      // `statfs` answers on every platform Node 18.15+ supports, with no tool.
      const stat = await fs.statfs(target);
      return {
        freeBytes: Number(stat.bavail) * Number(stat.bsize),
        totalBytes: Number(stat.blocks) * Number(stat.bsize),
        detail: null,
      };
    } catch {
      return { freeBytes: null, totalBytes: null, detail: null };
    }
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

  /**
   * A screen frame, or a diagnostic saying why there is none.
   *
   * The default collector is a real one: `grim`/`import` on Linux, PowerShell on
   * Windows. `output.frame` is a base64 PNG the console can render directly.
   */
  private async captureScreen(): Promise<ExecuteResult> {
    if (!this.options.captureScreen) {
      return {
        ok: true,
        exitCode: 0,
        output: {
          headless: true,
          reason: 'captureScreen was not wired into this executor',
          frame: null,
          collectedAt: new Date().toISOString(),
        },
      };
    }

    try {
      const frame = await this.options.captureScreen();
      /*
       * A null frame means a backend exists but this host has no screen, or
       * none of the known tools is installed. Saying which one is the
       * difference between "fix the wiring" and "this machine is a server".
       */
      const reason =
        frame === null
          ? process.platform === 'win32'
            ? 'PowerShell 截屏返回空帧'
            : '未找到可用截屏工具（grim / import 均失败），本机可能是无头服务器'
          : undefined;
      return {
        ok: true,
        exitCode: 0,
        output: {
          headless: frame === null,
          ...(reason !== undefined ? { reason } : {}),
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
