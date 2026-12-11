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
import { realpathSync } from 'node:fs';
import fs from 'node:fs/promises';
import type { FileHandle } from 'node:fs/promises';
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
  /*
   * Only the town's *logs* are allowed, not its data directory.
   *
   * `data/` holds `vault.enc`, the bootstrap config and every zone workspace, so
   * allowing it made `tail_file` a way to read the credential vault. The log
   * subdirectory keeps the original intent — "let the operator read the server's
   * own log" — without the rest of the tree.
   */
  return ['/var/log', resolveTownLogsDir(), os.tmpdir()];
}

/**
 * The town's log directory, which is the only part of its data tree that is readable.
 *
 * Resolved from `TOWN_DATA_DIR` when the daemon runs detached from the town, and from
 * the working directory otherwise, so a clone anywhere works.
 */
export function resolveTownLogsDir(env: NodeJS.ProcessEnv = process.env): string {
  return path.join(path.resolve(env['TOWN_DATA_DIR'] ?? 'data'), 'logs');
}

/** Kept for callers that only ever ran on Linux. */
export const DEFAULT_ALLOWED_ROOTS = ['/var/log', resolveTownLogsDir(), os.tmpdir()] as const;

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

export type ExecutorCommand =
  | 'host_metrics'
  | 'tail_file'
  | 'capture_screen_frame'
  | 'pointer_click';

export const ALLOWED_COMMANDS: readonly ExecutorCommand[] = [
  'host_metrics',
  'tail_file',
  'capture_screen_frame',
  /*
   * The one command that mutates the desktop. It is deliberately narrow: a
   * single click at a coordinate that must be non-negative integers, with an
   * optional button. No keystrokes, no drags, no wheel — those would let a
   * caller compose an action the owner never saw in the relay window.
   */
  'pointer_click',
];

/** Largest coordinate accepted; anything beyond a 16K desktop is a bad request. */
const MAX_POINTER_COORDINATE = 16_384;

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
 * The Windows click script.
 *
 * The coordinate and the button enter through environment variables that this
 * module sets on the child; the script body is a constant. Nothing from a
 * caller is ever interpolated into it, which is what makes a handed-in number
 * unable to become code.
 */
const WIN_CLICK_SCRIPT = [
  'Add-Type -AssemblyName System.Windows.Forms',
  '$x = [int]$env:TOWN_CLICK_X',
  '$y = [int]$env:TOWN_CLICK_Y',
  'if ($env:TOWN_CLICK_BUTTON -eq "right") {',
  '  $b = [System.Windows.Forms.MouseButtons]::Right',
  '} else {',
  '  $b = [System.Windows.Forms.MouseButtons]::Left',
  '}',
  '[System.Windows.Forms.Cursor]::Position = New-Object System.Drawing.Point $x, $y',
  'Add-Type -Namespace T -Name P -MemberDefinition \'[DllImport("user32.dll")] public static extern void mouse_event(int f, int x, int y, int d, int e);\'',
  '$flag = if ($env:TOWN_CLICK_BUTTON -eq "right") { 0x08 } else { 0x02 }',
  '$up = if ($env:TOWN_CLICK_BUTTON -eq "right") { 0x10 } else { 0x04 }',
  '[T.P]::mouse_event($flag, 0, 0, 0, 0)',
  '[T.P]::mouse_event($up, 0, 0, 0, 0)',
].join('; ');

/**
 * The real pointer backend.
 *
 * Linux prefers `xdotool` and falls back to `ydotool` (Wayland); both are given
 * an argv of literal flags plus the two numbers. A host with neither reports
 * that plainly instead of pretending to click.
 */
export async function defaultPointerClick(input: {
  x: number;
  y: number;
  button: 'left' | 'right';
}): Promise<{ ok: boolean; detail: string }> {
  const buttonArg = input.button === 'right' ? '3' : '1';

  if (process.platform === 'win32') {
    return new Promise((resolve) => {
      execFile(
        'powershell.exe',
        ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', WIN_CLICK_SCRIPT],
        {
          timeout: 10_000,
          shell: false,
          windowsHide: true,
          env: {
            ...process.env,
            TOWN_CLICK_X: String(input.x),
            TOWN_CLICK_Y: String(input.y),
            TOWN_CLICK_BUTTON: input.button,
          },
        },
        (err) => {
          resolve(
            err
              ? { ok: false, detail: 'powershell click failed: ' + String(err.message).slice(0, 120) }
              : { ok: true, detail: 'clicked via user32' },
          );
        },
      );
    });
  }

  const xdotool = await new Promise<{ ok: boolean; detail: string }>((resolve) => {
    execFile(
      'xdotool',
      ['mousemove', String(input.x), String(input.y), 'click', buttonArg],
      { timeout: 10_000, shell: false },
      (err) =>
        resolve(
          err
            ? { ok: false, detail: 'xdotool unavailable: ' + String(err.message).slice(0, 100) }
            : { ok: true, detail: 'clicked via xdotool' },
        ),
    );
  });
  if (xdotool.ok) return xdotool;

  return new Promise((resolve) => {
    execFile(
      'ydotool',
      ['mousemove', '-a', String(input.x), String(input.y), 'click', '0xC0', buttonArg],
      { timeout: 10_000, shell: false },
      (err) =>
        resolve(
          err
            ? { ok: false, detail: 'no pointer tool (xdotool / ydotool)' }
            : { ok: true, detail: 'clicked via ydotool' },
        ),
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
  /**
   * Moves the pointer and clicks. Injected so a test can observe the call
   * without a display; absent means this host cannot be pointed at.
   */
  readonly pointerClick?: (input: { x: number; y: number; button: 'left' | 'right' }) => Promise<
    { ok: boolean; detail: string }
  >;
}

/**
 * File names that are never readable, wherever they live.
 *
 * An allowed root is a directory decision; this is a content decision, and it has to be
 * separate because `.env` can appear under any directory. `vault.enc` was reachable
 * through the old `data/` root with no check at all.
 */
const DENIED_FILE = /(^|\/)(\.env(\.[^/]*)?|vault\.enc(\..*)?|[^/]*\.enc|[^/]*\.pem|[^/]*\.key|[^/]*secret[^/]*|[^/]*\.p12|[^/]*\.pfx|id_rsa|id_ed25519|authorized_keys|shadow|passwd)$/i;

/** True when the path names a credential-shaped file, by basename. */
export function isDeniedFileName(candidate: string): boolean {
  const base = path.basename(candidate).toLowerCase();
  if (base === '.env' || base.startsWith('.env.')) return true;
  if (base.endsWith('.enc') || base.endsWith('.pem') || base.endsWith('.key')) return true;
  if (base.endsWith('.p12') || base.endsWith('.pfx')) return true;
  if (base.includes('secret')) return true;
  if (base === 'id_rsa' || base === 'id_ed25519' || base === 'authorized_keys') return true;
  if (base === 'shadow' || base === 'passwd') return true;
  return DENIED_FILE.test(base);
}

/** Chunk size for the reverse reader; one read of this much at a time. */
const TAIL_CHUNK_BYTES = 64 * 1024;

/**
 * The last `wantLines` lines of a file, read backwards from the end.
 *
 * Reads at most one chunk past the point where the requested line count is satisfied,
 * so a multi-gigabyte log costs the same as a small one. A file that does not end in a
 * newline still yields its final partial line.
 */
export async function readTail(
  file: string,
  wantLines: number,
): Promise<{ ok: true; content: string } | { ok: false; error: string }> {
  let handle: FileHandle;
  try {
    handle = await fs.open(file, 'r');
  } catch (err) {
    return { ok: false, error: 'OPEN_FAILED: ' + (err instanceof Error ? err.message : String(err)) };
  }

  try {
    const stat = await handle.stat();
    if (!stat.isFile()) return { ok: false, error: 'NOT_A_FILE' };

    let position = stat.size;
    const chunks: Buffer[] = [];
    let newlines = 0;
    let carriedBytes = 0;

    while (position > 0 && newlines <= wantLines) {
      const size = Math.min(TAIL_CHUNK_BYTES, position);
      position -= size;
      const buffer = Buffer.allocUnsafe(size);
      const { bytesRead } = await handle.read(buffer, 0, size, position);
      if (bytesRead === 0) break;
      const chunk = buffer.subarray(0, bytesRead);
      chunks.unshift(chunk);
      carriedBytes += bytesRead;
      for (const byte of chunk) if (byte === 0x0a) newlines += 1;
      // A single line longer than MAX_TAIL_BYTES is truncated rather than read whole.
      if (carriedBytes > MAX_TAIL_BYTES) break;
    }

    const text = Buffer.concat(chunks).toString('utf8');
    const all = text.split('\n');
    // A trailing newline makes the last element empty; drop it before counting.
    if (all.length > 0 && all[all.length - 1] === '') all.pop();
    return { ok: true, content: all.slice(-wantLines).join('\n') };
  } catch (err) {
    return { ok: false, error: 'READ_FAILED: ' + (err instanceof Error ? err.message : String(err)) };
  } finally {
    await handle.close().catch(() => undefined);
  }
}

/**
 * Resolves symlinks in the part of a path that exists, then appends the rest.
 *
 * `realpathSync` alone refuses a path that does not exist, but containment has to be
 * decidable before the file is created or when it is simply absent. Walking up to the
 * deepest existing ancestor keeps the symlink protection — a link in the existing part
 * is still followed, so an escape still fails — while giving a stable answer for the
 * rest.
 */
function resolveForContainment(candidate: string): string {
  const absolute = path.resolve(candidate);
  const missing: string[] = [];
  let cursor = absolute;
  for (;;) {
    try {
      const real = realpathSync(cursor);
      return missing.length === 0 ? real : path.join(real, ...missing.reverse());
    } catch {
      const parent = path.dirname(cursor);
      // At the filesystem root with nothing resolving: fall back to the lexical path.
      if (parent === cursor) return absolute;
      missing.push(path.basename(cursor));
      cursor = parent;
    }
  }
}

/**
 * True when `candidate` really lives inside one of `roots`.
 *
 * Compared after resolving symlinks: a link under an allowed root that points at
 * `/etc/shadow` passed the old string comparison and was read.
 */
export function isInsideRoots(candidate: string, roots: readonly string[]): boolean {
  const real = resolveForContainment(candidate);
  for (const root of roots) {
    const base = resolveForContainment(root);
    if (real === base) return true;
    if (real.startsWith(base + path.sep)) return true;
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
      case 'pointer_click':
        return this.pointerClick(input.args ?? {});
    }
  }

  /**
   * One click at a validated coordinate.
   *
   * Coordinates arrive as numbers, are rejected unless they are integers within
   * the desktop ceiling, and reach the backend as numbers — never as a string
   * spliced into a command line. The backend itself is a fixed script with the
   * values passed as environment variables (Windows) or argv (Linux), so a
   * coordinate cannot become code.
   */
  private async pointerClick(args: Record<string, unknown>): Promise<ExecuteResult> {
    const rawX = args['x'];
    const rawY = args['y'];
    const x = typeof rawX === 'number' ? rawX : Number.NaN;
    const y = typeof rawY === 'number' ? rawY : Number.NaN;
    const button = args['button'] === 'right' ? 'right' : 'left';

    if (
      !Number.isInteger(x) ||
      !Number.isInteger(y) ||
      x < 0 ||
      y < 0 ||
      x > MAX_POINTER_COORDINATE ||
      y > MAX_POINTER_COORDINATE
    ) {
      return {
        ok: false,
        exitCode: 1,
        error: 'INVALID_COORDINATE: x and y must be non-negative integers within 16384',
      };
    }

    if (!this.options.pointerClick) {
      return {
        ok: true,
        exitCode: 0,
        output: {
          clicked: false,
          reason: 'pointerClick was not wired into this executor (headless host)',
          x,
          y,
          button,
        },
      };
    }

    try {
      const result = await this.options.pointerClick({ x, y, button });
      return {
        ok: result.ok,
        exitCode: result.ok ? 0 : 1,
        output: { clicked: result.ok, x, y, button, detail: result.detail },
      };
    } catch (err) {
      return {
        ok: false,
        exitCode: 1,
        error: 'POINTER_FAILED: ' + (err instanceof Error ? err.message : String(err)).slice(0, 200),
      };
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

    if (isDeniedFileName(resolved)) {
      return {
        ok: false,
        exitCode: 1,
        error: 'PATH_DENIED: ' + path.basename(resolved),
      };
    }

    const lines = readLineCount(args['lines']);
    /*
     * Read the tail here rather than shelling out to `tail`.
     *
     * There is no `tail` on a Windows host, so the old version could never work there;
     * and it passed the whole file through a 256 KB buffer before slicing, which is the
     * one thing a streaming reader exists to avoid.
     */
    const tailed = await readTail(resolved, lines);
    if (!tailed.ok) {
      return { ok: false, exitCode: 1, error: tailed.error };
    }
    return {
      ok: true,
      exitCode: 0,
      output: {
        path: resolved,
        lines,
        content: tailed.content.slice(0, MAX_TAIL_BYTES),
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
