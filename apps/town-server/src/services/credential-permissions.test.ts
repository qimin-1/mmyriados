/**
 * A wrong file mode must be reported, not assumed away.
 *
 * Measured: `data/vault.enc` was `0660 root:town-worker`. Every process in the group could
 * read the encrypted vault and carry it off for an offline attack. Nothing in the startup
 * path looked at the mode at all, so this had been true since the file was created.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import {
  checkCredentialPermissions,
  describePermissionFinding,
  suggestPermissionFix,
} from './credential-permissions.js';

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

function write(file: string, mode: number): string {
  fs.writeFileSync(file, 'x');
  fs.chmodSync(file, mode);
  return file;
}

// Windows has no POSIX mode bits, so every assertion below would be about the platform.
const onPosix = process.platform !== 'win32';

describe.runIf(onPosix)('credential permission check', () => {
  it('flags the vault at 0660, which is what the deployment actually had', () => {
    const dir = makeTempDir('perm-');
    const vault = write(path.join(dir, 'vault.enc'), 0o660);
    const env = write(path.join(dir, '.env'), 0o640);

    const findings = checkCredentialPermissions({ vaultPath: vault, envPath: env });

    expect(findings).toHaveLength(1);
    expect(findings[0]!.path).toBe(vault);
    expect(findings[0]!.problem).toBe('TOO_PERMISSIVE');
  });

  it('accepts the tightened modes', () => {
    const dir = makeTempDir('perm-');
    const vault = write(path.join(dir, 'vault.enc'), 0o600);
    const env = write(path.join(dir, '.env'), 0o640);
    expect(checkCredentialPermissions({ vaultPath: vault, envPath: env })).toEqual([]);
  });

  it('flags a file any process at all can read', () => {
    const dir = makeTempDir('perm-');
    const vault = write(path.join(dir, 'vault.enc'), 0o644);
    const env = write(path.join(dir, '.env'), 0o644);
    const findings = checkCredentialPermissions({ vaultPath: vault, envPath: env });
    // Both are wrong for different reasons: the vault is group+other readable, the env
    // file is other-readable.
    expect(findings.map((f) => path.basename(f.path)).sort()).toEqual(['.env', 'vault.enc']);
  });

  it('flags a group-writable vault even when other bits are clear', () => {
    const dir = makeTempDir('perm-');
    const vault = write(path.join(dir, 'vault.enc'), 0o620);
    const env = write(path.join(dir, '.env'), 0o640);
    expect(checkCredentialPermissions({ vaultPath: vault, envPath: env })).toHaveLength(1);
  });

  it('says nothing about a file that does not exist yet', () => {
    const dir = makeTempDir('perm-');
    expect(
      checkCredentialPermissions({
        vaultPath: path.join(dir, 'absent.enc'),
        envPath: path.join(dir, 'absent.env'),
      }),
    ).toEqual([]);
  });

  it('describes the finding in octal and suggests the exact chmod', () => {
    const dir = makeTempDir('perm-');
    const vault = write(path.join(dir, 'vault.enc'), 0o660);
    const finding = checkCredentialPermissions({ vaultPath: vault, envPath: vault })[0]!;
    expect(describePermissionFinding(finding)).toContain('0660');
    expect(describePermissionFinding(finding)).toContain('0600');
    expect(suggestPermissionFix(finding)).toBe(`chmod 0600 '${vault}'`);
  });
});
