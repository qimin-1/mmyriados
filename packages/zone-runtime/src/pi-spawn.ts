/**
 * Starting the `pi` coding agent as a Node script, with no shell on either platform.
 *
 * `spawn(piBin, …)` breaks in two ways:
 *   * on Windows npm installs `pi` as a `.cmd` shim, and a batch file cannot be
 *     executed with `shell: false` — the spawn answers ENOENT;
 *   * a configured value that is a name rather than a file depends on PATH lookup,
 *     which is exactly what hides the shim problem.
 *
 * Both are solved the way pi's own RpcClient solves them: resolve the CLI's
 * JavaScript entry and run `node <entry> …`. The executable is the literal `node`,
 * so the call is argv-only and no configured value can become part of a command
 * line.
 *
 * `detached` is set on POSIX only, making the child a process-group leader so the
 * watchdog can signal `-pid` and take the grandchildren with it. Windows has no
 * negative pid; `taskkill /T` walks the tree there instead.
 */
import { spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';

/** Package whose CLI entry a bare `pi` name is resolved through. */
export const PI_PACKAGE = '@earendil-works/pi-coding-agent';

/** Arguments that put `pi` into the headless RPC mode the town drives. */
export const PI_RPC_ARGS = ['--mode', 'rpc', '--provider', 'town-proxy'] as const;

/** Raised when no Node entry can be found for the configured value. */
export class PiLaunchError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'PiLaunchError';
  }
}

/** True when the value names a JavaScript file. */
export function isJsEntry(bin: string): boolean {
  return /\.(c|m)?js$/i.test(bin);
}

/** Reads `package.json#bin` and returns the absolute JS entry, or null. */
export function binEntryFromPackage(pkgPath: string): string | null {
  try {
    const parsed = JSON.parse(fs.readFileSync(pkgPath, 'utf8')) as {
      bin?: string | Readonly<Record<string, string>>;
    };
    const bin = parsed.bin;
    const relative = typeof bin === 'string' ? bin : bin ? Object.values(bin)[0] : undefined;
    if (!relative) return null;
    const resolved = path.resolve(path.dirname(pkgPath), relative);
    return fs.existsSync(resolved) ? resolved : null;
  } catch {
    return null;
  }
}

/** Locates the installed package's JS entry; null when it is not resolvable. */
export function resolvePiJsEntry(): string | null {
  try {
    const require = createRequire(import.meta.url);
    const pkgPath = require.resolve(`${PI_PACKAGE}/package.json`);
    return binEntryFromPackage(pkgPath);
  } catch {
    return null;
  }
}

/** First line of a file, or null when unreadable. */
function firstLine(file: string): string | null {
  try {
    const fd = fs.openSync(file, 'r');
    const buf = Buffer.alloc(160);
    const read = fs.readSync(fd, buf, 0, buf.length, 0);
    fs.closeSync(fd);
    const text = buf.subarray(0, read).toString('utf8');
    return text.split('\n')[0] ?? '';
  } catch {
    return null;
  }
}

/** True when the file's shebang runs a Node interpreter. */
export function hasNodeShebang(file: string): boolean {
  const line = firstLine(file);
  if (line === null || !line.startsWith('#!')) return false;
  const tokens = line.slice(2).trim().split(/\s+/);
  // `#!/usr/bin/env node`, `#!/usr/local/bin/node`, `#!C:\...\node.exe`.
  const base = path.basename((tokens[0] ?? '').replace(/\\/g, '/')).toLowerCase();
  if (base === 'node' || base === 'node.exe') return true;
  if (base !== 'env') return false;
  const target = path.basename((tokens[1] ?? '').replace(/\\/g, '/')).toLowerCase();
  return target === 'node' || target === 'node.exe';
}

/** Absolute path of a bare command name via PATH, or null. */
function findOnPath(name: string): string | null {
  const dirs = (process.env['PATH'] ?? '').split(path.delimiter).filter(Boolean);
  for (const dir of dirs) {
    const candidate = path.join(dir, name);
    if (fs.existsSync(candidate)) return candidate;
  }
  return null;
}

/**
 * Resolves the JavaScript entry to hand to Node for a configured `piBin`.
 *
 * Accepted: an explicit `.js`, a bare name whose package entry resolves, or an
 * absolute script whose shebang runs Node (that is what npm and the test fixtures
 * write). Anything else raises — a native binary or a foreign-runtime shim cannot
 * be started by Node, and a per-platform fallback is the very thing this module
 * removes.
 */
export function resolveNodeEntry(piBin: string): string {
  if (isJsEntry(piBin)) return piBin;

  const bareName = /^[A-Za-z0-9._-]+$/.test(piBin);
  if (bareName) {
    const packaged = resolvePiJsEntry();
    if (packaged) return packaged;
    const found = findOnPath(piBin);
    if (found && isJsEntry(found)) return found;
    if (found && hasNodeShebang(found)) return found;
    throw new PiLaunchError(
      `cannot locate the JavaScript entry of "${piBin}": the package is not installed ` +
        'in this workspace and PATH has no Node script for it. Install ' +
        PI_PACKAGE +
        ' or point the coding driver at its dist/cli.js.',
    );
  }

  if (hasNodeShebang(piBin)) return piBin;

  throw new PiLaunchError(
    `"${piBin}" cannot be started by Node: expected a .js entry or a script whose shebang runs Node.`,
  );
}

export interface SpawnPiInput {
  /** Configured `pi` binary: absolute entry, absolute shim, or bare name. */
  readonly piBin: string;
  readonly modelName: string;
  readonly cwd: string;
  readonly env: NodeJS.ProcessEnv;
}

/**
 * Starts `pi --mode rpc --provider town-proxy --model <name>` as a Node script.
 *
 * Throws `PiLaunchError` when the entry cannot be resolved: a clear failure at
 * session start beats a child that exits with ENOENT later.
 */
export function spawnPi(input: SpawnPiInput): ChildProcess {
  const entry = resolveNodeEntry(input.piBin);
  const argv: string[] = [entry, ...PI_RPC_ARGS, '--model', input.modelName];
  return spawn('node', argv, {
    shell: false,
    detached: process.platform !== 'win32',
    windowsHide: true,
    cwd: input.cwd,
    env: input.env,
    stdio: ['pipe', 'pipe', 'pipe'],
  });
}
