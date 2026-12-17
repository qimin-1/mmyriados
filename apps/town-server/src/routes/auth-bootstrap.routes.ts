import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import { createSessionToken, hashPassword, hashToken, verifyPassword } from '@ai-town/vault-security';
import type { FastifyInstance } from 'fastify';
import { validateConfigPatch } from '@ai-town/shared-types';
import { z } from 'zod';
import { withTransaction } from '@ai-town/kernel-core';
import { SESSION_COOKIE_NAME, WS_TICKET_PREFIX } from '../auth-hook.js';
import type { TownServerContext } from '../context.js';
import { readEmergencyStop, writeEmergencyStop } from '../services/emergency-stop.js';
import { recordRevisionHistory } from '../services/governance-service.js';
import { SESSION_TTL_DAYS, sessionCookieSecure } from '../services/cookie-policy.js';
import { IpFailureRateLimiter, clientIpFor } from '../services/rate-limiter.js';

const execFileAsync = promisify(execFile);

/**
 * Login is the other unauthenticated route. Failures are counted per source IP;
 * a successful login clears the counter so an owner who mistyped once is not
 * penalised for the rest of the window.
 *
 * One limiter, one key. An earlier revision kept a second counting Map keyed on
 * `request.ip` next to this one; behind the relay `request.ip` was the proxy
 * address, so the second counter lumped every visitor together (fifteen wrong
 * guesses anywhere locked the whole world out) while the first one was keyed on
 * `clientIpFor(..., false)`, which also resolved to the proxy. Both are gone:
 * the request now carries the real client address via `trustProxy`, and this
 * limiter is the single place that spends the budget.
 */
const loginLimiter = new IpFailureRateLimiter();

/** Concurrent live sessions kept per user; older ones are expired on the next login. */
const KEEP_SESSIONS_PER_USER = 5;

const CredentialsSchema = z.object({
  username: z.string().trim().min(1).max(64),
  password: z.string().min(6).max(256),
});

const PatchConfigBodySchema = z.union([
  z.object({
    key: z.string().min(1),
    value: z.unknown(),
    expectedVersion: z.number().int().positive().optional(),
    reason: z.string().max(512).optional(),
  }),
  z.object({
    updates: z.record(z.string(), z.unknown()),
    expectedVersion: z.number().int().positive().optional(),
    reason: z.string().max(512).optional(),
  }),
]);

async function checkHostBinary(
  name: string,
  extraCandidates: readonly string[] = [],
): Promise<{ available: boolean; path: string | null; version: string | null }> {
  const candidates = [...extraCandidates, name];
  for (const bin of candidates) {
    if (bin.includes('/') && !fs.existsSync(bin)) {
      continue;
    }
    try {
      const { stdout, stderr } = await execFileAsync(bin, ['--version'], {
        timeout: 3000,
        env: { PATH: `${path.dirname(bin)}:/usr/local/bin:/usr/bin:/bin` },
      });
      const versionLine = (stdout || stderr).trim().split(/\r?\n/)[0] ?? null;
      let resolvedPath = bin;
      if (!bin.includes('/')) {
        try {
          const whichRes = await execFileAsync('which', [bin], { timeout: 2000 });
          resolvedPath = whichRes.stdout.trim() || bin;
        } catch {
          resolvedPath = bin;
        }
      }
      return { available: true, path: resolvedPath, version: versionLine };
    } catch {
      // try next candidate
    }
  }
  return { available: false, path: null, version: null };
}

/** True when uv is already reachable from any of the probed locations. */
async function isUvAvailable(ctx: { dataDir: string }): Promise<boolean> {
  const dataUvPath = path.join(ctx.dataDir, 'bin', 'uv');
  const probe = await checkHostBinary('uv', [dataUvPath, '/root/.local/bin/uv', '/usr/local/bin/uv']);
  return probe.available;
}

export function registerAuthBootstrapRoutes(
  app: FastifyInstance,
  ctx: TownServerContext,
): void {
  app.get('/api/health', async () => {
    await ctx.pool.query('SELECT 1');
    return {
      ok: true,
      status: 'UP',
      emergencyStopped: ctx.emergencyStopped,
      ts: new Date().toISOString(),
    };
  });

  app.post('/api/auth/setup', async (request, reply) => {
    const parsed = CredentialsSchema.safeParse(request.body);
    if (!parsed.success) {
      return reply.code(400).send({ error: 'INVALID_INPUT', issues: parsed.error.issues });
    }

    /*
     * The first-run guard is an INSERT ... WHERE NOT EXISTS, not a COUNT then INSERT.
     *
     * Two setup calls arriving together both passed the COUNT (only `username` is unique, so
     * two different names both succeeded) and the town ended up with two OWNER accounts. This
     * is the account-creation path, so it has to be one atomic statement. The session row is
     * created on the same client inside one transaction for the same reason.
     */
    const passwordHash = hashPassword(parsed.data.password);
    const { token, tokenHash } = createSessionToken();
    const expiresAt = new Date(Date.now() + SESSION_TTL_DAYS * 86_400_000);

    const created = await withTransaction(ctx.pool, async (client) => {
      const userRes = await client.query<{ user_id: string; username: string; role: string }>(
        `INSERT INTO users (username, password_hash, role)
         SELECT $1, $2, 'OWNER'
          WHERE NOT EXISTS (SELECT 1 FROM users)
         RETURNING user_id, username, role`,
        [parsed.data.username, passwordHash],
      );
      const user = userRes.rows[0];
      if (!user) return null;
      await client.query(
        `INSERT INTO auth_sessions (user_id, token_hash, expires_at)
         VALUES ($1, $2, $3)`,
        [user.user_id, tokenHash, expiresAt],
      );
      return user;
    });

    if (!created) {
      return reply.code(409).send({
        error: 'SETUP_ALREADY_COMPLETED',
        message: 'Owner account already exists',
      });
    }
    const user = created;

    reply.setCookie(SESSION_COOKIE_NAME, token, {
      httpOnly: true,
      sameSite: 'lax',
      path: '/',
      expires: expiresAt,
      // Per-request, not per-build: HTTPS on the public domain, plain HTTP on
      // the LAN where a Secure cookie would simply be discarded.
      secure: sessionCookieSecure(request.protocol),
    });

    return reply.code(201).send({
      ok: true,
      user: { userId: user.user_id, username: user.username, role: user.role },
      token,
    });
  });

  app.post('/api/auth/login', async (request, reply) => {
    // `trustProxy` is configured in app.ts, so `request.ip` is already the real
    // client address as reported by the local reverse proxy. Reading a
    // forwarded header here as well would be a second, disagreeing source.
    const sourceIp = clientIpFor(request, false);
    const decision = loginLimiter.check(sourceIp);
    if (!decision.allowed) {
      return reply
        .code(429)
        .header('Retry-After', String(decision.retryAfterSec ?? 60))
        .send({ error: 'RATE_LIMITED', message: 'Too many failed login attempts' });
    }

    const parsed = CredentialsSchema.safeParse(request.body);
    if (!parsed.success) {
      return reply.code(400).send({ error: 'INVALID_INPUT', issues: parsed.error.issues });
    }

    const userRes = await ctx.pool.query<{
      user_id: string;
      username: string;
      password_hash: string;
      role: string;
    }>(
      `SELECT user_id, username, password_hash, role
       FROM users WHERE username = $1 LIMIT 1`,
      [parsed.data.username],
    );

    const user = userRes.rows[0];
    if (!user || !verifyPassword(parsed.data.password, user.password_hash)) {
      loginLimiter.recordFailure(sourceIp);
      return reply.code(401).send({ error: 'INVALID_CREDENTIALS', message: 'Invalid username or password' });
    }

    loginLimiter.recordSuccess(sourceIp);
    const { token, tokenHash } = createSessionToken();
    const expiresAt = new Date(Date.now() + SESSION_TTL_DAYS * 86_400_000);
    await ctx.pool.query(
      `INSERT INTO auth_sessions (user_id, token_hash, expires_at)
       VALUES ($1, $2, $3)`,
      [user.user_id, tokenHash, expiresAt],
    );
    /*
     * Retire this user's older sessions.
     *
     * Measured live: 211 valid OWNER sessions, 154 of them for `operator` — every login added
     * a 7-day credential that can restore the database or rotate every API key, and none was
     * ever retired. A few concurrent sessions are normal (tabs, phone, second browser), so the
     * newest `KEEP_SESSIONS_PER_USER` stay live; the rest are expired, not deleted, so the
     * session list still shows them as history.
     */
    await ctx.pool
      .query(
        `UPDATE auth_sessions SET revoked_at = NOW()
          WHERE user_id = $1
            AND revoked_at IS NULL
            AND expires_at > NOW()
            AND session_id NOT IN (
              SELECT session_id FROM auth_sessions
               WHERE user_id = $1 AND revoked_at IS NULL AND expires_at > NOW()
               ORDER BY created_at DESC
               LIMIT $2
            )`,
        [user.user_id, KEEP_SESSIONS_PER_USER],
      )
      .catch(() => undefined);

    reply.setCookie(SESSION_COOKIE_NAME, token, {
      httpOnly: true,
      sameSite: 'lax',
      path: '/',
      expires: expiresAt,
      secure: sessionCookieSecure(request.protocol),
    });

    return {
      ok: true,
      user: { userId: user.user_id, username: user.username, role: user.role },
      token,
    };
  });

  /**
   * Mints a 90-second WebSocket ticket for the calling session.
   *
   * The browser and the phone both need to authenticate a socket, and a socket
   * URL ends up in proxy logs and browser history — the place where a 30-day
   * session token must never appear. The ticket is a real `auth_sessions` row
   * with a 90-second life, single-use (the handshake revokes it), and rejected
   * by the REST hook because of its prefix.
   */
  app.post('/api/ws-ticket', async (request) => {
    const user = request.townUser;
    if (!user) {
      // The preHandler guarantees this; keeping the check makes the route safe
      // to mount anywhere.
      return { ok: false, error: 'UNAUTHORIZED' };
    }
    const { token } = createSessionToken();
    const ticket = `${WS_TICKET_PREFIX}${token}`;
    const expiresAt = new Date(Date.now() + 90_000);
    await ctx.pool.query(
      `INSERT INTO auth_sessions (user_id, token_hash, expires_at)
       VALUES ($1, $2, $3)`,
      [user.userId, hashToken(ticket), expiresAt],
    );
    return {
      ok: true,
      ticket,
      expiresAt: expiresAt.toISOString(),
      expiresInSeconds: 90,
    };
  });

  app.post('/api/auth/logout', async (request, reply) => {
    if (request.townUser) {
      await ctx.pool.query(
        `UPDATE auth_sessions SET revoked_at = NOW() WHERE session_id = $1`,
        [request.townUser.sessionId],
      );
    }
    reply.clearCookie(SESSION_COOKIE_NAME, { path: '/' });
    return { ok: true };
  });

  app.get('/api/bootstrap/status', async () => {
    const [usersRes, epRes, modRes, zoneRes, agentRes] = await Promise.all([
      ctx.pool.query<{ c: string }>('SELECT COUNT(*)::text AS c FROM users'),
      ctx.pool.query<{ c: string }>('SELECT COUNT(*)::text AS c FROM api_endpoints WHERE enabled = TRUE'),
      ctx.pool.query<{ c: string }>('SELECT COUNT(*)::text AS c FROM api_models WHERE enabled = TRUE'),
      ctx.pool.query<{ c: string }>('SELECT COUNT(*)::text AS c FROM zones'),
      ctx.pool.query<{ c: string }>('SELECT COUNT(*)::text AS c FROM agents'),
    ]);

    const endpointsCount = Number(epRes.rows[0]?.c ?? '0');
    const modelsCount = Number(modRes.rows[0]?.c ?? '0');

    return {
      hasOwner: Number(usersRes.rows[0]?.c ?? '0') > 0,
      endpointsCount,
      modelsCount,
      zonesCount: Number(zoneRes.rows[0]?.c ?? '0'),
      agentsCount: Number(agentRes.rows[0]?.c ?? '0'),
      needsFirstRunWizard: endpointsCount === 0 || modelsCount === 0,
      emergencyStopped: ctx.emergencyStopped,
    };
  });

  app.get('/api/bootstrap/host-doctor', async () => {
    const dataUvPath = path.join(ctx.dataDir, 'bin', 'uv');
    const [git, uv, python3, bwrap, pgDump] = await Promise.all([
      checkHostBinary('git'),
      checkHostBinary('uv', [dataUvPath, '/root/.local/bin/uv', '/usr/local/bin/uv']),
      checkHostBinary('python3'),
      checkHostBinary('bwrap'),
      checkHostBinary('pg_dump'),
    ]);

    const checks = { git, uv, python3, bwrap, pg_dump: pgDump };
    const allGreen = Object.values(checks).every((c) => c.available);
    return { checks, allGreen };
  });

  /**
   * Spec 10.1: the doctor reports uv missing; this is the one-click fix.
   *
   * uv ships as a single binary, so it is downloaded straight into
   * `data/bin/uv` — inside the data dir the doctor probes first. Nothing is
   * written to /usr or /usr/local, so removing the file undoes the install.
   */
  app.post('/api/bootstrap/install-uv', async (_request, reply) => {
    if (await isUvAvailable(ctx)) {
      return { ok: true, alreadyInstalled: true };
    }

    const binDir = path.join(ctx.dataDir, 'bin');
    const target = path.join(binDir, 'uv');
    // `fs` here is the sync namespace; the async API lives on fs.promises.
    const fsAsync = fs.promises;
    await fsAsync.mkdir(binDir, { recursive: true, mode: 0o755 });

    // Architecture is resolved from the live CPU, not from config, so an image
    // built on amd64 does not fetch an arm64 binary on first boot.
    const archMap: Record<string, string> = {
      x64: 'x86_64',
      arm64: 'aarch64',
    };
    const arch = archMap[process.arch];
    if (!arch) {
      return reply.code(400).send({
        error: 'UNSUPPORTED_ARCH',
        message: `No uv build mapping for ${process.arch}`,
      });
    }

    const asset = `uv-${arch}-unknown-linux-gnu.tar.gz`;
    const url = `https://github.com/astral-sh/uv/releases/latest/download/${asset}`;

    try {
      // execFile with an argv list: the URL is a constant built from a fixed
      // template plus a whitelisted arch name, never from request input.
      await execFileAsync(
        'curl',
        ['-fsSL', '--max-time', '120', '-o', path.join(binDir, asset), url],
        { timeout: 150_000 },
      );
      await execFileAsync('tar', ['-xzf', path.join(binDir, asset), '-C', binDir], {
        timeout: 60_000,
      });
      // The tarball unpacks to <prefix>/uv; move it to the probed location.
      const unpacked = path.join(binDir, `uv-${arch}-unknown-linux-gnu`, 'uv');
      await fsAsync.rename(unpacked, target);
      await fsAsync.chmod(target, 0o755);

      ctx.wsHub.publishAlert('TOAST_INFO', { message: `uv installed at ${target}` });
      return { ok: true, path: target };
    } catch (err) {
      const message = err instanceof Error ? err.message : 'install failed';
      return reply.code(500).send({
        error: 'INSTALL_FAILED',
        message,
        hint: '海外下载受限时可在宿主手动安装：pip3 install --break-system-packages uv',
      });
    }
  });

  app.get('/api/config', async () => {
    return ctx.configStore.getSnapshot();
  });

  app.patch('/api/config', async (request, reply) => {
    const parsed = PatchConfigBodySchema.safeParse(request.body);
    if (!parsed.success) {
      return reply.code(400).send({ error: 'INVALID_INPUT', issues: parsed.error.issues });
    }

    const updatedBy = request.townUser?.username ?? 'OWNER';
    const ifMatchRaw = request.headers['if-match'];
    const ifMatchVer =
      typeof ifMatchRaw === 'string' ? Number(ifMatchRaw.replace(/"/g, '').trim()) : undefined;
    const expectedVersion = parsed.data.expectedVersion ?? (Number.isInteger(ifMatchVer) ? ifMatchVer : undefined);

    let snapshot = await ctx.configStore.getSnapshot();
    if (expectedVersion !== undefined && expectedVersion !== snapshot.version) {
      return reply.code(409).send({
        error: 'VERSION_CONFLICT',
        message: 'config version changed; refresh and retry',
        currentVersion: snapshot.version,
      });
    }
    const diff = 'key' in parsed.data ? { [parsed.data.key]: parsed.data.value } : parsed.data.updates;
    const validation = validateConfigPatch(snapshot.values, diff, 'OWNER_LOCAL');
    if (!validation.valid) {
      return reply.code(400).send({ error: 'INVALID_CONFIG', message: 'config invariant violation', fieldErrors: validation.fieldErrors });
    }
    if ('key' in parsed.data) {
      snapshot = await ctx.configStore.patchConfig(parsed.data.key, parsed.data.value, updatedBy);
    } else {
      snapshot = await ctx.configStore.patchConfigBatch(parsed.data.updates, updatedBy);
    }
    await recordRevisionHistory(ctx.pool, {
      objectRef: 'system.config',
      rev: snapshot.version,
      diff,
      snapshot: snapshot.values,
      actorRef: updatedBy,
      reason: parsed.data.reason ?? 'config_patch',
    }).catch(() => undefined);

    ctx.runtimeConfig?.invalidate();
    ctx.wsHub.publishVisual('CONFIG_UPDATED', { version: snapshot.version });
    return snapshot;
  });

  app.post('/api/town/emergency-stop', async (request) => {
    /*
     * Persisted before anything else runs.
     *
     * The order matters: if the process dies between the write and the shutdown,
     * the restart sees `stopped: true` and stays stopped. The reverse order left a
     * window where zones were stopped but the flag was not durable.
     */
    const by = request.townUser?.username ?? 'OWNER';
    const state = await writeEmergencyStop(ctx.pool, true, by);
    ctx.emergencyStopped = true;
    await ctx.supervisor.shutdownAll();
    const stopPayload = { emergencyStopped: true, epoch: state.epoch, by: state.by, ts: state.at };
    ctx.wsHub.publishAlert('EMERGENCY_STOP', stopPayload);
    ctx.wsHub.publishAlert('TOWN_STOPPED', stopPayload);
    return { ok: true, emergencyStopped: true, epoch: state.epoch };
  });

  app.post('/api/town/resume', async (request) => {
    // Owner resume is the only lever that lifts the stop; a restart, a quota reset,
    // a pulse or a device coming online must not (spec §02.3).
    const by = request.townUser?.username ?? 'OWNER';
    const state = await writeEmergencyStop(ctx.pool, false, by);
    ctx.emergencyStopped = false;
    ctx.quotaLedger.burstBreaker.reset();
    ctx.wsHub.publishAlert('TOWN_RESUMED', {
      emergencyStopped: false,
      epoch: state.epoch,
      by: state.by,
      ts: state.at,
    });
    return { ok: true, emergencyStopped: false, epoch: state.epoch };
  });

  /**
   * Read-only view of the stop state, so the console can show it after a restart
   * without waiting for the next poll.
   */
  app.get('/api/town/emergency-stop', async () => {
    const state = await readEmergencyStop(ctx.pool);
    return { ok: true, ...state };
  });
}
