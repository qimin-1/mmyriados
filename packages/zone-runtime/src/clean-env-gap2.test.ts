/**
 * Gap 2 (part 1) — the clean env had no Windows plumbing and no caches.
 *
 * Two measured failures, both invisible on Linux:
 *   * a Windows child started without `SYSTEMROOT` cannot resolve DLLs, and one without
 *     `TEMP`/`TMP` has nowhere to put a tempfile — both look like the tool's own bug;
 *   * a zone that ran `pip install` re-downloaded every time, because no cache dir and
 *     no mirror ever reached it.
 *
 * The mirror/cache channel takes values, never variable names, and a secret-shaped name
 * in `extraAllowlistedVars` is refused — otherwise the "allowlist" would be a way to
 * pass `NPM_TOKEN`.
 */
import path from 'node:path';

import { describe, expect, it } from 'vitest';

import { buildCleanSubprocessEnv, SubprocessEnvSecurityError } from './clean-env.js';

const isWin = process.platform === 'win32';

describe('the controlled package-manager channel', () => {
  it('derives every cache directory from one root', () => {
    const env = buildCleanSubprocessEnv({
      taskHomeDir: '/tmp/task-home',
      packageManager: { cacheRootDir: '/tmp/zcache' },
    });

    expect(env['UV_CACHE_DIR']).toBe(path.join('/tmp/zcache', 'uv'));
    expect(env['NPM_CONFIG_CACHE']).toBe(path.join('/tmp/zcache', 'npm'));
    expect(env['PIP_CACHE_DIR']).toBe(path.join('/tmp/zcache', 'pip'));
  });

  it('passes a mirror and a CA bundle under fixed names only', () => {
    const env = buildCleanSubprocessEnv({
      taskHomeDir: '/tmp/task-home',
      packageManager: {
        pipIndexUrl: 'https://mirror.example.com/simple',
        npmRegistry: 'https://registry.example.com/',
        sslCertFile: '/etc/ssl/private-root.pem',
      },
    });

    expect(env['PIP_INDEX_URL']).toBe('https://mirror.example.com/simple');
    expect(env['NPM_CONFIG_REGISTRY']).toBe('https://registry.example.com/');
    expect(env['SSL_CERT_FILE']).toBe(path.resolve('/etc/ssl/private-root.pem'));
  });

  it('emits none of them when the channel is absent', () => {
    const env = buildCleanSubprocessEnv({ taskHomeDir: '/tmp/task-home' });
    for (const key of ['UV_CACHE_DIR', 'NPM_CONFIG_CACHE', 'PIP_CACHE_DIR', 'SSL_CERT_FILE']) {
      expect(key in env, key).toBe(false);
    }
  });

  it('cannot be used to smuggle a credential through the mirror field name', () => {
    // The value is a URL, so a caller cannot rename the variable — but a value is not
    // the only thing that could leak, so the name set is fixed and the check below
    // covers the other channel.
    expect(() =>
      buildCleanSubprocessEnv({
        taskHomeDir: '/tmp/task-home',
        extraAllowlistedVars: { NPM_TOKEN: 'npm_secret' },
      }),
    ).toThrow(SubprocessEnvSecurityError);
  });
});

describe('the secret-shaped key guard', () => {
  it('refuses credential-shaped names in extraAllowlistedVars', () => {
    for (const key of [
      'NPM_TOKEN',
      'AWS_SECRET_ACCESS_KEY',
      'GITHUB_PASSWORD',
      'STRIPE_API_KEY',
      'MY_APIKEY',
      'SERVICE_CREDENTIALS',
      'DOCKER_AUTH',
    ]) {
      expect(
        () => buildCleanSubprocessEnv({ taskHomeDir: '/tmp/h', extraAllowlistedVars: { [key]: 'x' } }),
        key,
      ).toThrow(SubprocessEnvSecurityError);
    }
  });

  it('still accepts the plain runtime vars the channel exists for', () => {
    const env = buildCleanSubprocessEnv({
      taskHomeDir: '/tmp/h',
      extraAllowlistedVars: { PORT: '8080', PI_CODING_AGENT_DIR: '/tmp/pi' },
    });
    expect(env['PORT']).toBe('8080');
    expect(env['PI_CODING_AGENT_DIR']).toBe('/tmp/pi');
  });

  it('leaves approvedVaultSecrets able to carry a credential, by design', () => {
    // That channel is the deliberate one: a zone's own approved secret arrives under
    // its own name, and the forbidden list still blocks the town's own keys.
    const env = buildCleanSubprocessEnv({
      taskHomeDir: '/tmp/h',
      approvedVaultSecrets: { EXT_SHOP_TOKEN: 'approved' },
    });
    expect(env['EXT_SHOP_TOKEN']).toBe('approved');
  });
});

describe.runIf(isWin)('Windows plumbing', () => {
  it('carries SYSTEMROOT and COMSPEC so a child can start at all', () => {
    const env = buildCleanSubprocessEnv({ taskHomeDir: 'C:\\tmp\\home' });
    expect(env['SYSTEMROOT']).toBeDefined();
    expect(env['COMSPEC']).toBeDefined();
  });

  it('always provides a writable temp', () => {
    const env = buildCleanSubprocessEnv({ taskHomeDir: 'C:\\tmp\\home' });
    expect(env['TEMP']).toBeDefined();
    expect(env['TMP']).toBeDefined();
  });
});

describe.runIf(!isWin)('POSIX carries no Windows plumbing', () => {
  it('does not invent SYSTEMROOT on Linux', () => {
    const env = buildCleanSubprocessEnv({ taskHomeDir: '/tmp/home' });
    expect('SYSTEMROOT' in env).toBe(false);
    expect('COMSPEC' in env).toBe(false);
  });
});
