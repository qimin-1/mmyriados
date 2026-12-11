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
  /**
   * Controlled package-manager settings.
   *
   * A zone that installs a dependency otherwise re-downloads it on every run, and the
   * public index is not reachable from every deployment. Each field is emitted under a
   * fixed name — the caller chooses the value, never the variable name — so this channel
   * cannot be used to inject a credential.
   */
  readonly packageManager?: {
    /** Root for tool caches; per-tool subdirectories are derived from it. */
    readonly cacheRootDir?: string;
    readonly pipIndexUrl?: string;
    readonly npmRegistry?: string;
    /** Extra CA bundle, for a mirror with a private root. */
    readonly sslCertFile?: string;
  };
}

const DEFAULT_SYSTEM_PATH =
  process.platform === 'win32'
    ? 'C:\\Windows\\System32;C:\\Windows'
    : '/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin';

/**
 * OS plumbing variables a Windows child cannot run without.
 *
 * Not configuration and not credentials: `SYSTEMROOT`/`WINDIR` locate the DLL loader,
 * `COMSPEC` locates the shell, `PATHEXT` decides whether `foo` means `foo.cmd`, and
 * `TEMP`/`TMP` give tempfiles somewhere writable.
 */
const WIN32_SYSTEM_ENV_KEYS = [
  'SYSTEMROOT',
  'WINDIR',
  'COMSPEC',
  'PATHEXT',
  'TEMP',
  'TMP',
] as const;

/**
 * Names that look like a credential, refused in any caller-supplied channel.
 *
 * `extraAllowlistedVars` exists for things like `PORT`; without this check it would
 * also accept `NPM_TOKEN` or `AWS_SECRET_ACCESS_KEY`, which is exactly the shape of
 * leak the clean env is meant to prevent.
 */
const SECRET_SHAPED_KEY =
  /(^|_)(SECRET|TOKEN|PASSWORD|PASSWD|APIKEY|API_KEY|PRIVATE_KEY|CREDENTIAL|CREDENTIALS|AUTH)(_|$)/i;

/**
 * Names the runtime mints itself and must hand to the child.
 *
 * `TOWN_PROXY_TOKEN` is created per session by the coding driver so the child can reach
 * the town's model proxy; it is never read from `process.env` and it expires with the
 * session. Exempted by exact name rather than by pattern — a pattern here would be a
 * hole, a name is a decision.
 */
const RUNTIME_MINTED_ENV_KEYS = new Set<string>(['TOWN_PROXY_TOKEN']);

function assertNotSecretShaped(key: string): void {
  if (RUNTIME_MINTED_ENV_KEYS.has(key.trim().toUpperCase())) return;
  if (SECRET_SHAPED_KEY.test(key)) {
    throw new SubprocessEnvSecurityError(
      `Key "${key}" looks like a credential and cannot be injected into subprocess environment`,
    );
  }
}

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

  /*
   * Windows needs four variables that are OS plumbing rather than configuration:
   * `SYSTEMROOT` to resolve DLLs, `COMSPEC` for anything that shells out, and
   * `TEMP`/`TMP` so a tempfile has a writable home. Their values come from the
   * parent process because there is no portable way to derive them; none is a
   * credential, and a missing one fails the child in a way that looks like its own bug.
   */
  if (process.platform === 'win32') {
    for (const key of WIN32_SYSTEM_ENV_KEYS) {
      const value = process.env[key];
      if (value !== undefined && value.length > 0) env[key] = value;
    }
    // A writable temp is not optional, and the parent's may not be reachable from the
    // zone's own home. The task home is bound writable by the sandbox.
    if (env['TEMP'] === undefined) env['TEMP'] = resolvedHome;
    if (env['TMP'] === undefined) env['TMP'] = resolvedHome;
  }

  const pm = options.packageManager;
  if (pm?.cacheRootDir !== undefined && pm.cacheRootDir.length > 0) {
    const cacheRoot = path.resolve(pm.cacheRootDir);
    env['UV_CACHE_DIR'] = path.join(cacheRoot, 'uv');
    env['NPM_CONFIG_CACHE'] = path.join(cacheRoot, 'npm');
    env['PIP_CACHE_DIR'] = path.join(cacheRoot, 'pip');
    // Without this, npm writes its logs and update notifier state to $HOME/.npm.
    env['YARN_CACHE_FOLDER'] = path.join(cacheRoot, 'yarn');
  }
  if (pm?.pipIndexUrl !== undefined && pm.pipIndexUrl.length > 0) {
    env['PIP_INDEX_URL'] = pm.pipIndexUrl;
  }
  if (pm?.npmRegistry !== undefined && pm.npmRegistry.length > 0) {
    env['NPM_CONFIG_REGISTRY'] = pm.npmRegistry;
  }
  if (pm?.sslCertFile !== undefined && pm.sslCertFile.length > 0) {
    env['SSL_CERT_FILE'] = path.resolve(pm.sslCertFile);
  }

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
      assertNotSecretShaped(key);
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
