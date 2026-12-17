/**
 * Runs a zone's declared inspection probes, read-only, and turns the output into
 * evidence the reviewer can actually judge.
 *
 * The declarations were loaded but never executed: `collectEvidence` joined their
 * *names* into the prompt, so a reviewer was told "this zone declares smoke(kind=SMOKE)"
 * and had to take the author's word for the result. A probe that was never run is
 * not evidence, it is a promise — and it is the promise the author just made.
 *
 * Every probe is:
 *   * executed with `shell: false`, so no argument can become a command;
 *   * confined to the zone's own directory as cwd;
 *   * capped in time and output, because a hung probe must not hold a review open;
 *   * read-only by contract: the manifest validator rejects a probe without a
 *     read-only verb, and this module refuses anything outside the allow-list too.
 *
 * A failing probe is reported as evidence (exit code + tail), not thrown: "the
 * declared check does not pass" is exactly what the reviewer needs to know.
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';

import type { ZoneProbeDeclaration } from './zone-probe-declarations.js';

/** Verbs a probe may run. Anything else is refused before spawning. */
const READ_ONLY_VERBS = new Set([
  'cat',
  'head',
  'tail',
  'wc',
  'ls',
  'stat',
  'file',
  'grep',
  'diff',
  'jq',
  'echo',
  'test',
  'true',
  'false',
]);

/**
 * Interpreters that may run a zone-authored script, under a fixed argv shape.
 *
 * A bare `python`/`node`/`sh` in the verb list meant any probe could execute
 * arbitrary code as the server user (a foundry manifest only had to declare
 * `{"bin":"python","args":["-c","import os;os.system(...)"]}`). The one shape a
 * probe legitimately needs is "run this script inside the zone", so the script
 * path is taken from the probe, validated as zone-relative, and the remaining
 * arguments may not add a second `-c`/`-e`.
 */
const SCRIPT_INTERPRETERS: ReadonlySet<string> = new Set(['python', 'python3', 'node']);

/** True when an interpreter argv would evaluate inline code instead of a script. */
function runsInlineCode(args: readonly string[]): boolean {
  return args.some((arg) => arg === '-c' || arg === '-e' || arg === '--eval' || arg === '-p');
}

/** One probe's result, whether it passed or not. */
export interface ProbeRunResult {
  readonly name: string;
  readonly kind: string;
  readonly command: string;
  readonly exitCode: number | null;
  /** Tail of combined stdout/stderr, already capped. */
  readonly output: string;
  readonly timedOut: boolean;
  readonly refused?: string;
}

export interface ProbeRunOptions {
  /** Zone package root; the probe's cwd and the only path it is allowed to touch. */
  readonly zoneDir: string;
  /** Per-probe wall clock. A review must not wait on a hung check. */
  readonly timeoutMs?: number;
  /** Bytes kept from the tail of the output. */
  readonly maxOutputBytes?: number;
}

const DEFAULT_TIMEOUT_MS = 8_000;
const DEFAULT_MAX_OUTPUT_BYTES = 2_048;

/**
 * Kills a probe and anything it spawned.
 *
 * A declaration frequently uses `sh -c`, which is a shell *with* a child: killing
 * the shell alone leaves the child holding the pipes open, so the parent's `close`
 * event waits for it. On POSIX the shell's own group id is the pid it reported when
 * spawned, so the negative pid reaches the whole group; on Windows `taskkill /T`
 * is the only way to reach a grandchild.
 */
function killTree(child: { pid?: number | undefined; kill(signal?: NodeJS.Signals): boolean }): void {
  const pid = child.pid;
  if (process.platform === 'win32') {
    if (pid !== undefined) {
      // Literal executable, no shell: nothing here can be interpolated.
      spawn('taskkill', ['/pid', String(pid), '/T', '/F'], {
        shell: false,
        windowsHide: true,
        stdio: 'ignore',
      }).on('error', () => undefined);
      return;
    }
    child.kill('SIGKILL');
    return;
  }
  if (pid !== undefined) {
    try {
      process.kill(-pid, 'SIGKILL');
      return;
    } catch {
      // No group (the child was not spawned detached); fall through to the direct kill.
    }
  }
  child.kill('SIGKILL');
}

/** Rejects an argument that tries to leave the zone directory. */
function looksLikeEscape(arg: string): boolean {
  if (arg.includes('..')) return true;
  if (arg.startsWith('/') || /^[A-Za-z]:[\\/]/.test(arg)) return true;
  return false;
}

/**
 * Picks the executable for a probe.
 *
 * A declaration names a `bin`; when it does not, the kind decides — `SMOKE` runs
 * `sh -c`, everything else reads state with `cat`. The fallback exists so a
 * minimal declaration still produces something real.
 */
function resolveCommand(probe: ZoneProbeDeclaration): { bin: string; args: string[] } | { refused: string } {
  const bin = probe.bin;
  const args = probe.args ? [...probe.args] : [];

  // The zone directory is the sandbox; an absolute path or `..` leaves it. This
  // check runs for EVERY shape, including the no-bin fallback that used to skip it.
  const escape = args.find(looksLikeEscape);
  if (escape !== undefined) {
    return { refused: `probe argument "${escape}" leaves the zone directory` };
  }

  if (!bin) {
    /*
     * No bin: read state with a plain reader, never a shell.
     *
     * The fallback used to return `sh -c <args joined>`, so a declaration could
     * smuggle a pipeline or `$(...)` into a "read-only" probe. Joining with a shell
     * is exactly the shape that made it executable.
     */
    return { bin: 'cat', args: args.length > 0 ? args : ['.'] };
  }

  const base = path.basename(bin).toLowerCase().replace(/\.exe$/, '');

  if (SCRIPT_INTERPRETERS.has(base)) {
    // Script mode only: the first argument must be a zone-relative file and no
    // inline-code flag may follow.
    const script = args[0];
    if (!script || runsInlineCode(args)) {
      return { refused: `probe interpreter "${bin}" must run a script file, not inline code` };
    }
    return { bin, args };
  }

  if (!READ_ONLY_VERBS.has(base)) {
    return { refused: `probe binary "${bin}" is not a read-only verb` };
  }
  return { bin, args };
}

/** Runs one probe, never throwing. */
export async function runZoneProbe(
  probe: ZoneProbeDeclaration,
  options: ProbeRunOptions,
): Promise<ProbeRunResult> {
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const maxBytes = options.maxOutputBytes ?? DEFAULT_MAX_OUTPUT_BYTES;
  const resolved = resolveCommand(probe);

  if ('refused' in resolved) {
    return {
      name: probe.name,
      kind: probe.kind,
      command: probe.bin ?? '(none)',
      exitCode: null,
      output: '',
      timedOut: false,
      refused: resolved.refused,
    };
  }

  const command = [resolved.bin, ...resolved.args].join(' ');
  return new Promise<ProbeRunResult>((resolve) => {
    let settled = false;
    let timedOut = false;
    const chunks: string[] = [];
    let bytes = 0;

    const child = spawn(resolved.bin, resolved.args, {
      cwd: options.zoneDir,
      shell: false,
      /*
       * A new process group, so the timeout can kill the probe *and* whatever it
       * started. `detached` is that on POSIX (the child becomes a group leader at
       * its own pid); on Windows it would open a console window, so it is skipped
       * there and `taskkill /T` is used instead.
       */
      detached: process.platform !== 'win32',
      // A probe is a check, not a service: no stdin, no window, no inherited env
      // beyond what the process needs to find its binaries.
      stdio: ['ignore', 'pipe', 'pipe'],
      env: {
        PATH: process.env['PATH'] ?? '/usr/local/bin:/usr/bin:/bin',
        LANG: 'C.UTF-8',
        HOME: options.zoneDir,
      },
      windowsHide: true,
    });

    const collect = (chunk: Buffer): void => {
      if (bytes >= maxBytes) return;
      const text = chunk.toString('utf8');
      const room = maxBytes - bytes;
      const kept = text.length > room ? text.slice(0, room) : text;
      chunks.push(kept);
      bytes += kept.length;
    };

    child.stdout?.on('data', collect);
    child.stderr?.on('data', collect);

    /*
     * The timer is cleared in `settle`, and `settle` is called from the exit path,
     * the timeout path and the error path, so exactly one result is produced. It is
     * deliberately not unref'd: an unref'd timer lets Node leave the loop before the
     * probe answers, which leaves this promise pending forever.
     */
    const timer = setTimeout(() => {
      timedOut = true;
      /*
       * Settle on the timeout, not on `close`.
       *
       * `sh -c 'sleep 5'` is a shell with a child; SIGKILL to the shell leaves
       * `sleep` alive and still holding the pipes, so `close` does not fire until
       * the grandchild exits — measured at 5.0s for a 120ms budget. Settling here
       * bounds the wait; the orphan is killed with the process group below.
       */
      killTree(child);
      settle(null);
    }, timeoutMs);

    function settle(exitCode: number | null): void {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({
        name: probe.name,
        kind: probe.kind,
        command,
        exitCode,
        output: chunks.join('').trim().slice(-maxBytes),
        timedOut,
      });
    }

    child.on('error', (err) => {
      chunks.push(String(err.message).slice(0, 200));
      settle(null);
    });
    child.on('close', (code) => settle(code));
  });
}

/**
 * Runs every declared probe for a zone and renders one evidence block.
 *
 * Bounded in count as well as per probe: a manifest that declares fifty checks
 * would otherwise turn one review into fifty processes.
 */
export async function runZoneProbes(
  dataDir: string,
  zoneId: string,
  probes: readonly ZoneProbeDeclaration[],
  options: { maxProbes?: number } = {},
): Promise<string> {
  const maxProbes = options.maxProbes ?? 4;
  if (probes.length === 0) return '';

  const zoneDir = path.join(dataDir, 'zones', zoneId);
  // A package that was removed still has a task referencing it; reporting that is
  // more useful than an empty block.
  const exists = await fs
    .stat(zoneDir)
    .then((s) => s.isDirectory())
    .catch(() => false);
  if (!exists) return `zoneProbes: package directory missing (${zoneDir})`;

  const results: ProbeRunResult[] = [];
  for (const probe of probes.slice(0, maxProbes)) {
    results.push(await runZoneProbe(probe, { zoneDir }));
  }

  const lines: string[] = ['zoneProbes:'];
  for (const result of results) {
    const verdict = result.refused
      ? `REFUSED(${result.refused})`
      : result.timedOut
        ? 'TIMEOUT'
        : result.exitCode === 0
          ? 'PASS'
          : `FAIL(exit ${String(result.exitCode)})`;
    lines.push(`- ${result.name} [${result.kind}] $${result.command} => ${verdict}`);
    if (result.output) {
      // Indented so the reviewer reads it as the probe's output, not as another
      // line of the objective.
      lines.push(
        result.output
          .split('\n')
          .slice(0, 12)
          .map((line) => `    ${line}`)
          .join('\n'),
      );
    }
  }
  const skipped = probes.length - results.length;
  if (skipped > 0) lines.push(`- (${String(skipped)} more probe(s) not run: cap ${String(maxProbes)})`);
  return lines.join('\n');
}

export { countLfLines, verifyLineCountReference } from './zone-reference-checkers.js';
