/**
 * Import-repo half of zone.foundry: clone an upstream repository safely.
 *
 * `cloneUpstream` existed as an optional port on the orchestrator and was never
 * supplied, so a `foundry_import_repo` task scaffolded a blank template and told
 * the agent to "import" a repository that was never downloaded. This is the real
 * implementation.
 *
 * Security rules, per the standing URL constraint:
 *   * only http/https
 *   * the host is resolved before the clone and every address must be public:
 *     loopback, private, link-local and reserved ranges are refused, so a wish
 *     cannot turn the foundry into a probe for the server's own LAN
 *   * git runs with a clean env, no terminal prompt, and a hard timeout
 */
import { spawn } from 'node:child_process';
import { lookup } from 'node:dns/promises';
import fs from 'node:fs/promises';
import net from 'node:net';
import path from 'node:path';

export interface CloneUpstreamInput {
  /** Upstream branch to check out; the default branch when absent. */
  readonly branch?: string;
  readonly repoUrl: string;
  readonly targetDir: string;
  readonly timeoutMs?: number;
  /** Optional egress proxy, e.g. http://127.0.0.1:7890 for a mirror setup. */
  readonly proxyUrl?: string;
}

export interface CloneUpstreamResult {
  readonly commitSha: string;
  readonly files: string[];
  readonly license?: string;
}

const BLOCKED_V4 = new net.BlockList();
BLOCKED_V4.addSubnet('0.0.0.0', 8, 'ipv4');
BLOCKED_V4.addSubnet('10.0.0.0', 8, 'ipv4');
BLOCKED_V4.addSubnet('100.64.0.0', 10, 'ipv4');
BLOCKED_V4.addSubnet('127.0.0.0', 8, 'ipv4');
BLOCKED_V4.addSubnet('169.254.0.0', 16, 'ipv4');
BLOCKED_V4.addSubnet('172.16.0.0', 12, 'ipv4');
BLOCKED_V4.addSubnet('192.0.0.0', 24, 'ipv4');
BLOCKED_V4.addSubnet('192.168.0.0', 16, 'ipv4');
BLOCKED_V4.addSubnet('198.18.0.0', 15, 'ipv4');
BLOCKED_V4.addSubnet('224.0.0.0', 4, 'ipv4');
BLOCKED_V4.addSubnet('240.0.0.0', 4, 'ipv4');

const BLOCKED_V6 = new net.BlockList();
BLOCKED_V6.addAddress('::', 'ipv6');
BLOCKED_V6.addAddress('::1', 'ipv6');
BLOCKED_V6.addSubnet('fc00::', 7, 'ipv6');
BLOCKED_V6.addSubnet('fe80::', 10, 'ipv6');

const BLOCKED_HOST_SUFFIXES = ['.localhost', '.local', '.internal', '.lan'];

/** True when a 32-hex commit id looks like a git object name. */
function isHexSha(value: string): boolean {
  if (value.length < 7 || value.length > 40) return false;
  for (const ch of value) {
    const code = ch.charCodeAt(0);
    const digit = code >= 48 && code <= 57;
    const lower = code >= 97 && code <= 102;
    const upper = code >= 65 && code <= 70;
    if (!digit && !lower && !upper) return false;
  }
  return true;
}

/** True when an address literal is loopback/private/reserved in any family. */
export function isBlockedAddress(address: string): boolean {
  const family = net.isIP(address);
  if (family === 4) return BLOCKED_V4.check(address, 'ipv4');
  if (family === 6) {
    // IPv4-mapped IPv6 (::ffff:127.0.0.1) must be judged as its IPv4 tail.
    const lower = address.toLowerCase();
    if (lower.startsWith('::ffff:')) {
      const tail = address.slice('::ffff:'.length);
      if (net.isIP(tail) === 4) return BLOCKED_V4.check(tail, 'ipv4');
    }
    return BLOCKED_V6.check(address, 'ipv6');
  }
  return false;
}

/**
 * Validates a clone URL and resolves its host. Throws with a reason; never
 * returns a URL that has not been resolved and checked.
 */
export async function assertSafeCloneUrl(
  repoUrl: string,
  resolveHost: (host: string) => Promise<string[]> = async (host) =>
    (await lookup(host, { all: true, verbatim: true })).map((r) => r.address),
): Promise<{ host: string; addresses: string[] }> {
  let url: URL;
  try {
    url = new URL(repoUrl);
  } catch {
    throw new Error(`repoUrl is not a URL: ${repoUrl}`);
  }

  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new Error(`repoUrl must be http(s), got ${url.protocol}`);
  }

  const host = url.hostname.replaceAll('[', '').replaceAll(']', '').toLowerCase();
  if (!host) throw new Error('repoUrl has no host');
  if (host === 'localhost' || BLOCKED_HOST_SUFFIXES.some((suffix) => host.endsWith(suffix))) {
    throw new Error(`repoUrl host is not a public host: ${host}`);
  }

  if (net.isIP(host) !== 0) {
    if (isBlockedAddress(host)) {
      throw new Error(`repoUrl points at a private/reserved address: ${host}`);
    }
    return { host, addresses: [host] };
  }

  const addresses = await resolveHost(host).catch(() => [] as string[]);
  if (addresses.length === 0) {
    throw new Error(`repoUrl host does not resolve: ${host}`);
  }
  for (const address of addresses) {
    if (isBlockedAddress(address)) {
      throw new Error(`repoUrl resolves to a private/reserved address: ${host} -> ${address}`);
    }
  }
  return { host, addresses };
}

interface RunResult {
  readonly exitCode: number | null;
  readonly stdout: string;
  readonly stderr: string;
}

/** argv-only spawn with a bounded timeout and an explicitly built env. */
function run(
  bin: string,
  args: readonly string[],
  cwd: string,
  timeoutMs: number,
  extraEnv: Record<string, string> = {},
): Promise<RunResult> {
  return new Promise((resolve) => {
    let child;
    try {
      child = spawn(bin, [...args], {
        cwd,
        shell: false,
        env: {
          PATH: '/usr/local/bin:/usr/bin:/bin',
          LANG: 'C.UTF-8',
          HOME: cwd,
          GIT_TERMINAL_PROMPT: '0',
          GIT_ASKPASS: '/bin/true',
          ...extraEnv,
        },
      });
    } catch (err) {
      resolve({ exitCode: null, stdout: '', stderr: err instanceof Error ? err.message : String(err) });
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
      child!.kill('SIGKILL');
      stderr += `\n[timed out after ${String(timeoutMs)}ms]`;
      finish(null);
    }, timeoutMs);

    child.stdout.on('data', (chunk: Buffer) => {
      stdout = (stdout + chunk.toString('utf8')).slice(-200_000);
    });
    child.stderr.on('data', (chunk: Buffer) => {
      stderr = (stderr + chunk.toString('utf8')).slice(-100_000);
    });
    child.on('error', (err) => {
      stderr += `\n${err.message}`;
      finish(null);
    });
    child.on('close', (code) => finish(code));
  });
}

/** Reads the first licence-like line, if any, without trusting the rest of the file. */
async function detectLicense(dir: string): Promise<string | undefined> {
  const entries = await fs.readdir(dir).catch(() => [] as string[]);
  const licenseFile = entries.find((name) => /^licen[cs]e/i.test(name));
  if (licenseFile) {
    const text = await fs
      .readFile(path.join(dir, licenseFile), 'utf8')
      .catch(() => '')
      .then((all) => all.slice(0, 400));
    if (/GNU AFFERO/i.test(text)) return 'AGPL';
    if (/GNU LESSER/i.test(text)) return 'LGPL';
    if (/GNU GENERAL PUBLIC/i.test(text)) return 'GPL';
    if (/Apache License/i.test(text)) return 'Apache-2.0';
    if (/MIT License/i.test(text)) return 'MIT';
    return path.basename(licenseFile);
  }
  const pkgRaw = await fs
    .readFile(path.join(dir, 'package.json'), 'utf8')
    .catch(() => null);
  if (pkgRaw) {
    try {
      const license = (JSON.parse(pkgRaw) as { license?: unknown }).license;
      if (typeof license === 'string') return license;
    } catch {
      // A malformed package.json is not a clone failure.
    }
  }
  return undefined;
}

/**
 * Clones at depth 1, then returns the exact commit, a bounded file list and the
 * licence. A failed clone throws with git's own stderr instead of returning an
 * empty directory that would silently become a blank scaffold.
 */
export async function cloneUpstreamRepo(
  input: CloneUpstreamInput,
  resolveHost?: (host: string) => Promise<string[]>,
): Promise<CloneUpstreamResult> {
  await assertSafeCloneUrl(input.repoUrl, resolveHost);

  const timeoutMs = input.timeoutMs ?? 120_000;
  const proxyEnv: Record<string, string> = input.proxyUrl
    ? { HTTPS_PROXY: input.proxyUrl, HTTP_PROXY: input.proxyUrl, ALL_PROXY: input.proxyUrl }
    : {};

  await fs.rm(input.targetDir, { recursive: true, force: true });
  await fs.mkdir(path.dirname(input.targetDir), { recursive: true });

  const clone = await run(
    'git',
    [
      'clone',
      '--depth',
      '1',
      '--single-branch',
      // Without --branch git takes the upstream default, which is not what the
      // owner selected when the request names one (F19).
      ...(input.branch ? ['--branch', input.branch] : []),
      '--quiet',
      input.repoUrl,
      input.targetDir,
    ],
    path.dirname(input.targetDir),
    timeoutMs,
    proxyEnv,
  );
  if (clone.exitCode !== 0) {
    const detail = (clone.stderr || clone.stdout).trim().slice(-800);
    throw new Error(`git clone failed (exit ${String(clone.exitCode)}): ${detail}`);
  }

  const head = await run('git', ['rev-parse', 'HEAD'], input.targetDir, 15_000);
  const commitSha = head.stdout.trim();
  if (head.exitCode !== 0 || !isHexSha(commitSha)) {
    throw new Error(`git clone produced no commit id: ${(head.stderr || head.stdout).slice(0, 300)}`);
  }

  const listed = await run('git', ['ls-files'], input.targetDir, 30_000);
  const files = listed.stdout
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean)
    .slice(0, 200);

  const license = await detectLicense(input.targetDir);

  return { commitSha, files, ...(license ? { license } : {}) };
}