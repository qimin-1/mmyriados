/**
 * Gap 2 (parts 2 & 3) — the edge daemon could read the vault, and needed `tail`.
 *
 * `defaultAllowedRoots()` returned the whole town `data/` directory, so a `tail_file`
 * request for `data/vault.enc` passed containment and the vault was streamed to the
 * caller. The check compared strings, so a symlink under an allowed root pointing at a
 * file outside it also passed.
 *
 * `tailFile` shelled out to `tail -n N`, which does not exist on a Windows host, and
 * loaded the whole file into a fixed buffer before slicing. The replacement reads
 * backwards from the end in bounded chunks.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import {
  isDeniedFileName,
  isInsideRoots,
  NodeDaemonExecutor,
  readTail,
  resolveTownLogsDir,
} from './executor.js';

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('the default readable roots', () => {
  it('exposes the log subdirectory, not the data directory', () => {
    const logs = resolveTownLogsDir({ TOWN_DATA_DIR: '/srv/town/data' } as NodeJS.ProcessEnv);
    expect(logs).toBe(path.join('/srv/town/data', 'logs'));
    // The vault lives one level up from this, which is the point.
    expect(logs).not.toBe(path.resolve('/srv/town/data'));
  });
});

describe('the credential file deny list', () => {
  it('refuses the vault and its backups', () => {
    for (const name of ['vault.enc', 'vault.enc.bak', 'anything.enc']) {
      expect(isDeniedFileName(path.join('/srv/town/data', name)), name).toBe(true);
    }
  });

  it('refuses dotenv files at any depth', () => {
    for (const p of ['/a/.env', '/a/b/.env.local', '/a/.env.production']) {
      expect(isDeniedFileName(p), p).toBe(true);
    }
  });

  it('refuses key material and ssh identity files', () => {
    for (const p of ['/x/server.pem', '/x/client.key', '/x/bundle.p12', '/home/u/.ssh/id_rsa']) {
      expect(isDeniedFileName(p), p).toBe(true);
    }
  });

  it('still allows an ordinary log file', () => {
    for (const p of ['/var/log/syslog', '/srv/town/data/logs/ai-town-os.log', '/tmp/a.log']) {
      expect(isDeniedFileName(p), p).toBe(false);
    }
  });
});

describe('containment after symlink resolution', () => {
  it('refuses a symlink that points outside the allowed root', () => {
    const root = makeTempDir('nd-root-');
    const outside = makeTempDir('nd-outside-');
    const target = path.join(outside, 'secret.txt');
    fs.writeFileSync(target, 'OUTSIDE_SECRET\n');
    const link = path.join(root, 'innocent.log');
    try {
      fs.symlinkSync(target, link);
    } catch {
      return; // A platform without symlink permission is not this test's subject.
    }

    // The string comparison would have said yes; the realpath comparison must not.
    expect(isInsideRoots(link, [root])).toBe(false);
  });

  it('accepts a symlink that stays inside the allowed root', () => {
    const root = makeTempDir('nd-root-');
    const real = path.join(root, 'real.log');
    fs.writeFileSync(real, 'ok\n');
    const link = path.join(root, 'alias.log');
    try {
      fs.symlinkSync(real, link);
    } catch {
      return;
    }
    expect(isInsideRoots(link, [root])).toBe(true);
  });

  it('classifies a path that does not exist by where it would live', () => {
    const root = makeTempDir('nd-root-');
    expect(isInsideRoots(path.join(root, 'not-yet.log'), [root])).toBe(true);
    expect(isInsideRoots(path.join(root, '..', 'escape.log'), [root])).toBe(false);
  });
});

describe('tail_file through the executor', () => {
  async function makeExecutor(root: string): Promise<NodeDaemonExecutor> {
    return new NodeDaemonExecutor({ allowedRoots: [root] });
  }

  it('refuses the vault even when it sits inside an allowed root', async () => {
    const root = makeTempDir('nd-data-');
    const vault = path.join(root, 'vault.enc');
    fs.writeFileSync(vault, 'VAULT_CIPHERTEXT\n');
    const exec = await makeExecutor(root);

    const result = await exec.execute({ command: 'tail_file', args: { path: vault, lines: 5 } });

    expect(result.ok).toBe(false);
    expect(String(result.error)).toContain('PATH_DENIED');
    expect(JSON.stringify(result)).not.toContain('VAULT_CIPHERTEXT');
  });

  it('returns the last lines of an ordinary log without a tail binary', async () => {
    const root = makeTempDir('nd-log-');
    const log = path.join(root, 'app.log');
    const lines = Array.from({ length: 500 }, (_, i) => `line-${String(i + 1)}`);
    fs.writeFileSync(log, lines.join('\n') + '\n');
    const exec = await makeExecutor(root);

    const result = await exec.execute({ command: 'tail_file', args: { path: log, lines: 3 } });

    expect(result.ok).toBe(true);
    const content = String((result.output as { content: string }).content);
    expect(content.split('\n')).toEqual(['line-498', 'line-499', 'line-500']);
  });

  it('refuses a path outside every allowed root', async () => {
    const root = makeTempDir('nd-log-');
    const exec = await makeExecutor(root);
    const result = await exec.execute({
      command: 'tail_file',
      args: { path: '/etc/shadow', lines: 3 },
    });
    expect(result.ok).toBe(false);
    expect(String(result.error)).toContain('PATH_NOT_ALLOWED');
  });
});

describe('the reverse reader', () => {
  it('reads a large file from the end without loading it whole', async () => {
    const dir = makeTempDir('nd-big-');
    const file = path.join(dir, 'big.log');
    // 4 MB of 64-byte lines: far past one chunk, so this exercises the loop.
    const line = 'x'.repeat(63);
    const count = 60_000;
    const fd = fs.openSync(file, 'w');
    for (let i = 0; i < count; i += 1) fs.writeSync(fd, `${line}${i}\n`);
    fs.closeSync(fd);

    const result = await readTail(file, 2);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const parts = result.content.split('\n');
    expect(parts.length).toBe(2);
    expect(parts[1]).toBe(`${line}${count - 1}`);
  });

  it('handles a file with no trailing newline', async () => {
    const dir = makeTempDir('nd-nonl-');
    const file = path.join(dir, 'x.log');
    fs.writeFileSync(file, 'a\nb\nc');
    const result = await readTail(file, 2);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.content).toBe('b\nc');
  });

  it('returns an error rather than throwing for a missing file', async () => {
    const dir = makeTempDir('nd-missing-');
    const result = await readTail(path.join(dir, 'nope.log'), 5);
    expect(result.ok).toBe(false);
  });

  it('refuses a directory', async () => {
    const dir = makeTempDir('nd-dir-');
    const result = await readTail(dir, 5);
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error).toContain('NOT_A_FILE');
  });
});
