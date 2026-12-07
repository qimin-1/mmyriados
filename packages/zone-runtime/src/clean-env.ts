import path from 'node:path';

/**
 * Keys that MUST NEVER enter any zone or coding-driver subprocess environment.
 */
export const FORBIDDEN_SUBPROCESS_ENV_KEYS = new Set<string>([
  'TOWN_MASTER_KEY',
  'DATABASE_URL',
  'TEST_DATABASE_URL',
  'TOWN_HMAC_SECRET',
  'TOWN_SESSION_SECRET',
  'ADMIN_BOOTSTRAP_PASSWORD',
  'VAULT_TRANSFER_PASSPHRASE',
]);

export class SubprocessEnvSecurityError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SubprocessEnvSecurityError';
  }
}

export interface BuildCleanSubprocessEnvOptions {
  /** Absolute or relative path to the task sandbox home directory. */
  readonly taskHomeDir: string;
  /** Zone runtime root (e.g., data/zones/<zone_id>/runtime) to prepend .venv/bin and node_modules/.bin. */
  readonly zoneRuntimeDir?: string;
  /** Shared town binary directory (e.g., data/bin). */
  readonly dataBinDir?: string;
  /** Safe baseline PATH without inheriting arbitrary host secrets. */
  readonly baseSystemPath?: string;
  /** Locale string; defaults to C.UTF-8. */
  readonly lang?: string;
  /** Owner timezone anchor; defaults to Asia/Shanghai. */
  readonly tz?: string;
  /** Optional outbound HTTP/HTTPS proxy URL. */
  readonly proxyUrl?: string;
  /** Optional NO_PROXY list. */
  readonly noProxy?: string;
  /** Explicitly vault-approved secrets for this zone (validated against forbidden list). */
  readonly approvedVaultSecrets?: Readonly<Record<string, string>>;
  /** Extra strictly allowlisted runtime vars (e.g., PI_CODING_AGENT_DIR, TOWN_PROXY_TOKEN, PORT). */
  readonly extraAllowlistedVars?: Readonly<Record<string, string>>;
}

const DEFAULT_SYSTEM_PATH =
  process.platform === 'win32'
    ? 'C:\\Windows\\System32;C:\\Windows'
    : '/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin';

function assertSafeEnvKey(key: string): void {
  const upper = key.trim().toUpperCase();
  if (FORBIDDEN_SUBPROCESS_ENV_KEYS.has(upper)) {
    throw new SubprocessEnvSecurityError(
      `Forbidden secret key "${key}" cannot be injected into subprocess environment`,
    );
  }
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) {
    throw new SubprocessEnvSecurityError(`Invalid environment variable name: "${key}"`);
  }
}

/**
 * Constructs a strict allowlist subprocess environment.
 * NEVER spreads process.env and hard-blocks TOWN_MASTER_KEY / DATABASE_URL / HMAC / session secrets.
 */
export function buildCleanSubprocessEnv(
  options: BuildCleanSubprocessEnvOptions,
): Record<string, string> {
  const resolvedHome = path.resolve(options.taskHomeDir);
  const pathSegments: string[] = [];

  if (options.zoneRuntimeDir) {
    const rt = path.resolve(options.zoneRuntimeDir);
    if (process.platform === 'win32') {
      pathSegments.push(path.join(rt, '.venv', 'Scripts'));
      pathSegments.push(path.join(rt, 'node_modules', '.bin'));
    } else {
      pathSegments.push(path.join(rt, '.venv', 'bin'));
      pathSegments.push(path.join(rt, 'node_modules', '.bin'));
    }
  }

  if (options.dataBinDir) {
    pathSegments.push(path.resolve(options.dataBinDir));
  }

  pathSegments.push(options.baseSystemPath ?? DEFAULT_SYSTEM_PATH);

  const env: Record<string, string> = {
    PATH: pathSegments.join(path.delimiter),
    HOME: resolvedHome,
    USERPROFILE: resolvedHome,
    LANG: options.lang ?? 'C.UTF-8',
    LC_ALL: options.lang ?? 'C.UTF-8',
    TZ: options.tz ?? 'Asia/Shanghai',
  };

  if (options.proxyUrl && options.proxyUrl.trim().length > 0) {
    const proxy = options.proxyUrl.trim();
    env['HTTP_PROXY'] = proxy;
    env['HTTPS_PROXY'] = proxy;
    env['http_proxy'] = proxy;
    env['https_proxy'] = proxy;
  }

  if (options.noProxy && options.noProxy.trim().length > 0) {
    const noProxy = options.noProxy.trim();
    env['NO_PROXY'] = noProxy;
    env['no_proxy'] = noProxy;
  }

  if (options.approvedVaultSecrets) {
    for (const [key, value] of Object.entries(options.approvedVaultSecrets)) {
      assertSafeEnvKey(key);
      env[key] = value;
    }
  }

  if (options.extraAllowlistedVars) {
    for (const [key, value] of Object.entries(options.extraAllowlistedVars)) {
      assertSafeEnvKey(key);
      env[key] = value;
    }
  }

  // Final defense-in-depth invariant check
  for (const forbiddenKey of FORBIDDEN_SUBPROCESS_ENV_KEYS) {
    if (Object.prototype.hasOwnProperty.call(env, forbiddenKey)) {
      delete env[forbiddenKey];
      throw new SubprocessEnvSecurityError(
        `Invariant violation: forbidden key "${forbiddenKey}" present in cleanEnv`,
      );
    }
  }

  return env;
}
