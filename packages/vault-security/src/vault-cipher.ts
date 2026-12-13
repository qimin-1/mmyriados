import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

export interface EncryptedEnvelope {
  readonly version: 1;
  readonly alg: 'aes-256-gcm';
  readonly iv: string;
  readonly authTag: string;
  readonly ciphertext: string;
}

export interface TransferBundle {
  readonly version: 1;
  readonly kdf: 'argon2id' | 'scrypt';
  readonly alg: 'aes-256-gcm';
  readonly salt: string;
  readonly iv: string;
  readonly authTag: string;
  readonly ciphertext: string;
}

export interface VaultCipherOptions {
  readonly vaultFilePath?: string;
  readonly masterKey?: string;
}

type Argon2SyncFn = (
  algorithm: 'argon2id' | 'argon2i' | 'argon2d',
  options: {
    message: string | Buffer;
    nonce: Buffer;
    parallelism: number;
    tagLength: number;
    memory: number;
    passes: number;
  },
) => Buffer;

const ARGON2_MEMORY_KIB = 65536;
const ARGON2_PASSES = 3;
const ARGON2_PARALLELISM = 1;
const KEY_BYTES = 32;
const IV_BYTES = 12;
const SALT_BYTES = 16;

function getArgon2Sync(): Argon2SyncFn | undefined {
  const candidate = (crypto as unknown as { argon2Sync?: Argon2SyncFn }).argon2Sync;
  return typeof candidate === 'function' ? candidate : undefined;
}

function deriveMasterKey(rawMasterKey: string): Buffer {
  const trimmed = rawMasterKey.trim();
  if (trimmed.length === 0) {
    throw new Error('TOWN_MASTER_KEY must be a non-empty string');
  }
  if (/^[0-9a-fA-F]{64}$/.test(trimmed)) {
    return Buffer.from(trimmed, 'hex');
  }
  return crypto.createHash('sha256').update(rawMasterKey, 'utf8').digest();
}

function deriveTransferKey(
  passphrase: string,
  salt: Buffer,
  preferredKdf?: 'argon2id' | 'scrypt',
): { key: Buffer; kdf: 'argon2id' | 'scrypt' } {
  if (!passphrase || passphrase.length === 0) {
    throw new Error('Transfer passphrase must be non-empty');
  }

  const argon2Sync = getArgon2Sync();
  if ((preferredKdf === undefined || preferredKdf === 'argon2id') && argon2Sync) {
    const key = argon2Sync('argon2id', {
      message: passphrase,
      nonce: salt,
      parallelism: ARGON2_PARALLELISM,
      tagLength: KEY_BYTES,
      memory: ARGON2_MEMORY_KIB,
      passes: ARGON2_PASSES,
    });
    return { key, kdf: 'argon2id' };
  }

  if (preferredKdf === 'argon2id' && !argon2Sync) {
    throw new Error('argon2id KDF is not supported by this Node.js runtime');
  }

  const key = crypto.scryptSync(passphrase, salt, KEY_BYTES, { N: 16384, r: 8, p: 1 });
  return { key, kdf: 'scrypt' };
}

function encryptAesGcm(plaintext: string, key: Buffer): Omit<EncryptedEnvelope, 'version' | 'alg'> {
  const iv = crypto.randomBytes(IV_BYTES);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const encrypted = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
  const authTag = cipher.getAuthTag();
  return {
    iv: iv.toString('base64'),
    authTag: authTag.toString('base64'),
    ciphertext: encrypted.toString('base64'),
  };
}

function decryptAesGcm(payload: Pick<EncryptedEnvelope, 'iv' | 'authTag' | 'ciphertext'>, key: Buffer): string {
  const iv = Buffer.from(payload.iv, 'base64');
  const authTag = Buffer.from(payload.authTag, 'base64');
  const ciphertext = Buffer.from(payload.ciphertext, 'base64');

  const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv);
  decipher.setAuthTag(authTag);
  const decrypted = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
  return decrypted.toString('utf8');
}

function defaultVaultPath(): string {
  // Relative to the working directory: the same default the server context uses,
  // so a clone anywhere keeps its vault inside its own tree.
  const dataDir = process.env.TOWN_DATA_DIR || 'data';
  return path.resolve(dataDir, 'vault.enc');
}

/**
 * AES-256-GCM encrypted secret vault persisted at `data/vault.enc` with mode `0600`.
 */
export class VaultCipher {
  readonly vaultFilePath: string;
  private readonly masterKeyBuf: Buffer;

  constructor(options: VaultCipherOptions = {}) {
    const rawMasterKey = options.masterKey ?? process.env.TOWN_MASTER_KEY;
    if (!rawMasterKey) {
      throw new Error('TOWN_MASTER_KEY is required to initialize VaultCipher');
    }
    this.masterKeyBuf = deriveMasterKey(rawMasterKey);
    this.vaultFilePath = options.vaultFilePath ?? defaultVaultPath();
  }

  /**
   * Encrypt an arbitrary plaintext string with the vault master key.
   */
  encryptString(plaintext: string): EncryptedEnvelope {
    return {
      version: 1,
      alg: 'aes-256-gcm',
      ...encryptAesGcm(plaintext, this.masterKeyBuf),
    };
  }

  /**
   * Decrypt an envelope previously produced by `encryptString`.
   */
  decryptString(envelope: EncryptedEnvelope): string {
    if (envelope.version !== 1 || envelope.alg !== 'aes-256-gcm') {
      throw new Error(`Unsupported vault envelope format: v${String(envelope.version)} ${envelope.alg}`);
    }
    return decryptAesGcm(envelope, this.masterKeyBuf);
  }

  /**
   * Read and decrypt all secret alias entries from `vault.enc` (returns `{}` if file absent).
   */
  readAll(): Record<string, string> {
    if (!fs.existsSync(this.vaultFilePath)) {
      return {};
    }
    const raw = fs.readFileSync(this.vaultFilePath, 'utf8');
    const envelope = JSON.parse(raw) as EncryptedEnvelope;
    const json = this.decryptString(envelope);
    const parsed = JSON.parse(json) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new Error('Corrupted vault payload: expected JSON object');
    }
    const entries: Record<string, string> = {};
    for (const [key, val] of Object.entries(parsed)) {
      if (typeof val === 'string') {
        entries[key] = val;
      }
    }
    return entries;
  }

  /**
   * Encrypt and atomically write all secret entries to `vault.enc` with strict `0600` permissions.
   */
  writeAll(secrets: Record<string, string>): void {
    const dir = path.dirname(this.vaultFilePath);
    fs.mkdirSync(dir, { recursive: true });

    const envelope = this.encryptString(JSON.stringify(secrets));
    const tmpPath = `${this.vaultFilePath}.tmp-${process.pid}-${crypto.randomUUID()}`;

    /*
     * Preserve the owner across the atomic replace.
     *
     * Measured: a root-run admin tool wrote this file and left it `root:root 0600`; the
     * service (user `town-worker`) then failed every model call with
     * `EACCES: permission denied, open '…/vault.enc'`. `chmod 0600` on a file the service cannot
     * read is still 0600, so nothing caught it. Reading the previous owner and applying it to
     * both the temp file and the result keeps the vault readable by whoever owned it.
     */
    const previous = (() => {
      try {
        const stat = fs.statSync(this.vaultFilePath);
        return { uid: stat.uid, gid: stat.gid };
      } catch {
        return null;
      }
    })();

    fs.writeFileSync(tmpPath, JSON.stringify(envelope), { encoding: 'utf8', mode: 0o600 });
    fs.chmodSync(tmpPath, 0o600);
    if (previous) {
      try {
        fs.chownSync(tmpPath, previous.uid, previous.gid);
      } catch {
        // A non-root writer cannot hand ownership to another user; the service's own writes
        // are the common case and never need this.
      }
    }
    fs.renameSync(tmpPath, this.vaultFilePath);
    fs.chmodSync(this.vaultFilePath, 0o600);
  }

  setSecret(alias: string, plaintextValue: string): void {
    if (!alias || alias.trim().length === 0) {
      throw new Error('Secret alias must be non-empty');
    }
    const current = this.readAll();
    current[alias] = plaintextValue;
    this.writeAll(current);
  }

  getSecret(alias: string): string | undefined {
    const current = this.readAll();
    return current[alias];
  }

  hasSecret(alias: string): boolean {
    const current = this.readAll();
    return Object.prototype.hasOwnProperty.call(current, alias);
  }

  deleteSecret(alias: string): boolean {
    const current = this.readAll();
    if (!Object.prototype.hasOwnProperty.call(current, alias)) {
      return false;
    }
    delete current[alias];
    this.writeAll(current);
    return true;
  }

  listAliases(): string[] {
    return Object.keys(this.readAll()).sort();
  }

  /**
   * Re-encrypt all vault secrets under a one-time transfer passphrase for host migration.
   */
  exportTransferBundle(passphrase: string): TransferBundle {
    const salt = crypto.randomBytes(SALT_BYTES);
    const { key, kdf } = deriveTransferKey(passphrase, salt);
    const secrets = this.readAll();
    const encrypted = encryptAesGcm(JSON.stringify(secrets), key);
    return {
      version: 1,
      kdf,
      alg: 'aes-256-gcm',
      salt: salt.toString('base64'),
      ...encrypted,
    };
  }

  /**
   * Decrypt a migration transfer bundle with `passphrase` and re-encrypt into `this.vaultFilePath`
   * using `newMasterKey`.
   */
  importTransferBundle(
    bundle: TransferBundle | string,
    passphrase: string,
    newMasterKey: string,
  ): VaultCipher {
    return VaultCipher.importTransferBundle(bundle, passphrase, newMasterKey, this.vaultFilePath);
  }

  /**
   * Decrypt a migration transfer bundle with `passphrase` and write a new `vault.enc`
   * encrypted under `newMasterKey`.
   */
  static importTransferBundle(
    bundle: TransferBundle | string,
    passphrase: string,
    newMasterKey: string,
    targetVaultPath?: string,
  ): VaultCipher {
    const parsed: TransferBundle =
      typeof bundle === 'string' ? (JSON.parse(bundle) as TransferBundle) : bundle;

    if (parsed.version !== 1 || parsed.alg !== 'aes-256-gcm') {
      throw new Error(`Unsupported transfer bundle format: v${String(parsed.version)} ${parsed.alg}`);
    }

    const salt = Buffer.from(parsed.salt, 'base64');
    const { key } = deriveTransferKey(passphrase, salt, parsed.kdf);
    const plaintext = decryptAesGcm(parsed, key);
    const secrets: unknown = JSON.parse(plaintext);

    /*
     * Validate before replacing the vault.
     *
     * The bundle's plaintext was cast straight to `Record<string, string>` and handed
     * to `writeAll`, which overwrites `vault.enc`. A bundle decrypting to `[]` or
     * `"x"` therefore bricked `readAll` (it iterates entries) and destroyed every
     * existing secret with no way back. A malformed bundle is refused instead.
     */
    if (
      secrets === null ||
      typeof secrets !== 'object' ||
      Array.isArray(secrets) ||
      Object.entries(secrets).some(
        ([name, value]) => name.length === 0 || typeof value !== 'string',
      )
    ) {
      throw new Error('Transfer bundle does not contain a string map; the vault was left untouched');
    }

    const nextVault = new VaultCipher({
      vaultFilePath: targetVaultPath,
      masterKey: newMasterKey,
    });
    nextVault.writeAll(secrets as Record<string, string>);
    return nextVault;
  }
}
