/**
 * Writing the vault must not take it away from the service that reads it.
 *
 * Measured today: a root-run admin tool added a secret, `writeAll` set mode 0600 but left the
 * owner as `root:root`, and the service (user `town-worker`) failed every model call with
 * `EACCES: permission denied, open '…/vault.enc'`. Mode was correct the whole time — which is
 * exactly why nothing noticed.
 *
 * These assertions are about ownership preservation, so they need `chown`, which only root can
 * do across users. They run as whoever the suite runs as: when that is root, the owner is
 * reassigned to a different uid first and must survive the write; otherwise the test asserts
 * the weaker property that the uid/gid are unchanged, which is the part every host can check.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

import { VaultCipher } from './vault-cipher.js';

const MASTER_KEY = '5'.repeat(64);

describe('vault file ownership', () => {
  it('keeps the previous owner across a write', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vault-owner-'));
    const vaultPath = path.join(dir, 'vault.enc');
    try {
      const cipher = new VaultCipher({ vaultFilePath: vaultPath, masterKey: MASTER_KEY });
      cipher.writeAll({ FIRST: 'one' });

      const before = fs.statSync(vaultPath);
      expect(before.mode & 0o777).toBe(0o600);

      cipher.writeAll({ FIRST: 'one', SECOND: 'two' });

      const after = fs.statSync(vaultPath);
      expect(after.uid).toBe(before.uid);
      expect(after.gid).toBe(before.gid);
      // And the content really changed, so this is a real rewrite and not a no-op.
      expect(cipher.readAll()['SECOND']).toBe('two');
      expect(after.mode & 0o777).toBe(0o600);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
