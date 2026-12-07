import crypto from 'node:crypto';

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

const PASSWORD_SALT_BYTES = 16;
const PASSWORD_KEY_BYTES = 32;
const ARGON2_MEMORY_KIB = 65536;
const ARGON2_PASSES = 3;
const ARGON2_PARALLELISM = 1;
const SCRYPT_N = 16384;
const SCRYPT_R = 8;
const SCRYPT_P = 1;

function getArgon2Sync(): Argon2SyncFn | undefined {
  const candidate = (crypto as unknown as { argon2Sync?: Argon2SyncFn }).argon2Sync;
  return typeof candidate === 'function' ? candidate : undefined;
}

/**
 * Hash a user password using Argon2id (when supported by Node runtime) or scrypt
 * with a random 16-byte salt.
 */
export function hashPassword(password: string): string {
  if (!password || password.length === 0) {
    throw new Error('Password must be a non-empty string');
  }

  const salt = crypto.randomBytes(PASSWORD_SALT_BYTES);
  const argon2Sync = getArgon2Sync();

  if (argon2Sync) {
    const derived = argon2Sync('argon2id', {
      message: password,
      nonce: salt,
      parallelism: ARGON2_PARALLELISM,
      tagLength: PASSWORD_KEY_BYTES,
      memory: ARGON2_MEMORY_KIB,
      passes: ARGON2_PASSES,
    });
    return `$argon2id$v=19$m=${ARGON2_MEMORY_KIB},t=${ARGON2_PASSES},p=${ARGON2_PARALLELISM}$${salt.toString('base64')}$${derived.toString('base64')}`;
  }

  const derived = crypto.scryptSync(password, salt, PASSWORD_KEY_BYTES, {
    N: SCRYPT_N,
    r: SCRYPT_R,
    p: SCRYPT_P,
  });
  return `$scrypt$N=${SCRYPT_N},r=${SCRYPT_R},p=${SCRYPT_P}$${salt.toString('base64')}$${derived.toString('base64')}`;
}

/**
 * Verify a candidate password against a stored Argon2id or scrypt hash using constant-time comparison.
 */
export function verifyPassword(password: string, storedHash: string): boolean {
  if (!password || !storedHash) {
    return false;
  }

  const parts = storedHash.split('$');
  // Format: ['', alg, ...params, saltB64, hashB64]
  if (parts[1] === 'argon2id' && parts.length === 6) {
    const paramPart = parts[3] ?? '';
    const saltB64 = parts[4] ?? '';
    const expectedB64 = parts[5] ?? '';
    const match = /^m=(\d+),t=(\d+),p=(\d+)$/.exec(paramPart);
    if (!match) {
      return false;
    }
    const argon2Sync = getArgon2Sync();
    if (!argon2Sync) {
      return false;
    }
    const salt = Buffer.from(saltB64, 'base64');
    const expected = Buffer.from(expectedB64, 'base64');
    if (salt.length === 0 || expected.length === 0) {
      return false;
    }
    const derived = argon2Sync('argon2id', {
      message: password,
      nonce: salt,
      memory: Number(match[1]),
      passes: Number(match[2]),
      parallelism: Number(match[3]),
      tagLength: expected.length,
    });
    return derived.length === expected.length && crypto.timingSafeEqual(derived, expected);
  }

  if (parts[1] === 'scrypt' && parts.length === 5) {
    const paramPart = parts[2] ?? '';
    const saltB64 = parts[3] ?? '';
    const expectedB64 = parts[4] ?? '';
    const match = /^N=(\d+),r=(\d+),p=(\d+)$/.exec(paramPart);
    if (!match) {
      return false;
    }
    const salt = Buffer.from(saltB64, 'base64');
    const expected = Buffer.from(expectedB64, 'base64');
    if (salt.length === 0 || expected.length === 0) {
      return false;
    }
    const derived = crypto.scryptSync(password, salt, expected.length, {
      N: Number(match[1]),
      r: Number(match[2]),
      p: Number(match[3]),
    });
    return derived.length === expected.length && crypto.timingSafeEqual(derived, expected);
  }

  return false;
}

/**
 * Compute the 64-character lowercase hex SHA-256 digest of a raw session/pairing token.
 */
export function hashToken(token: string): string {
  return crypto.createHash('sha256').update(token, 'utf8').digest('hex');
}

/**
 * Generate a cryptographically random URL-safe session token and its SHA-256 hash.
 */
export function createSessionToken(bytes = 32): { token: string; tokenHash: string } {
  const token = crypto.randomBytes(bytes).toString('base64url');
  return {
    token,
    tokenHash: hashToken(token),
  };
}
