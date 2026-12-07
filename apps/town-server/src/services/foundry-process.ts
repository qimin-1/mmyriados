/**
 * Runs a generated adapter for the smoke test.
 *
 * Two rules, both about not repeating a production bug:
 *   * argv only, `shell: false` — a generated file name must never be able to
 *     become a shell command
 *   * a clean environment with no secrets — the adapter is generated code and must
 *     not inherit the server's credentials
 *
 * Output is bounded: a runaway adapter printing megabytes must not fill memory
 * before its timeout fires.
 */
import { spawn } from 'node:child_process';

export interface ProcessOutcome {
  readonly exitCode: number | null;
  readonly stdout: string;
  readonly stderr: string;
}

/** Cap on captured stdout; longer output keeps only the tail. */
const MAX_STDOUT = 200_000;
/** Cap on captured stderr. */
const MAX_STDERR = 100_000;

/** Runs one process with a hard timeout and returns its captured output. */
export function runProcessWithTimeout(
  bin: string,
  args: readonly string[],
  cwd: string,
  timeoutMs: number,
): Promise<ProcessOutcome> {
  return new Promise((resolve) => {
    let child;
    try {
      child = spawn(bin, [...args], {
        cwd,
        shell: false,
        env: {
          PATH: '/usr/local/bin:/usr/bin:/bin',
          LANG: 'C.UTF-8',
          // HOME must exist inside the zone: some runtimes want a writable home.
          HOME: cwd,
          PYTHONDONTWRITEBYTECODE: '1',
        },
      });
    } catch (err) {
      resolve({
        exitCode: null,
        stdout: '',
        stderr: err instanceof Error ? err.message : String(err),
      });
      return;
    }

    let stdout = '';
    let stderr = '';
    let settled = false;

    const finish = (exitCode: number | null): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ exitCode, stdout, stderr });
    };

    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      stitch('timed out after ' + String(timeoutMs) + 'ms');
      finish(null);
    }, timeoutMs);

    function stitch(note: string): void {
      stderr = (stderr + '\n[' + note + ']').slice(-MAX_STDERR);
    }

    child.stdout.on('data', (chunk: Buffer) => {
      stdout += chunk.toString('utf8');
      if (stdout.length > MAX_STDOUT) stdout = stdout.slice(-MAX_STDOUT / 2);
    });
    child.stderr.on('data', (chunk: Buffer) => {
      stderr += chunk.toString('utf8');
      if (stderr.length > MAX_STDERR) stderr = stderr.slice(-MAX_STDERR / 2);
    });
    child.on('error', (err) => {
      stitch(err.message);
      finish(null);
    });
    child.on('close', (code) => finish(code));
  });
}
