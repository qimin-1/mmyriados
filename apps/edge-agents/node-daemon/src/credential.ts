/**
 * Credential persistence for the edge daemon.
 *
 * Stored as JSON at 0600. The secret is never logged and never leaves the host
 * except as the WS Authorization header.
 */
import fs from 'node:fs/promises';
import path from 'node:path';

export interface StoredCredential {
  deviceId: string;
  deviceType: string;
  clientSecret: string;
  serverUrl: string;
  pairedAt: string;
}

export async function readCredential(file: string): Promise<StoredCredential | null> {
  try {
    const raw = await fs.readFile(file, 'utf8');
    const parsed = JSON.parse(raw) as StoredCredential;
    if (!parsed.deviceId || !parsed.clientSecret) return null;
    return parsed;
  } catch {
    return null;
  }
}

export async function writeCredential(file: string, cred: StoredCredential): Promise<void> {
  await fs.mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.tmp`;
  await fs.writeFile(tmp, JSON.stringify(cred, null, 2), { encoding: 'utf8', mode: 0o600 });
  // Atomic replace so a crash cannot leave a truncated credential.
  await fs.rename(tmp, file);
  await fs.chmod(file, 0o600);
}
