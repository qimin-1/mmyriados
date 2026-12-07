import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import { createSessionToken, hashPassword, verifyPassword } from '@ai-town/vault-security';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { SESSION_COOKIE_NAME } from '../auth-hook.js';
import type { TownServerContext } from '../context.js';

const execFileAsync = promisify(execFile);

const CredentialsSchema = z.object({
  username: z.string().trim().min(1).max(64),
  password: z.string().min(6).max(256),
});

const PatchConfigBodySchema = z.union([
  z.object({
    key: z.string().min(1),
    value: z.unknown(),
  }),
  z.object({
    updates: z.record(z.string(), z.unknown()),
  }),
]);

interface LoginAttemptRecord {
  count: number;
  resetAt: number;
}

const SESSION_TTL_DAYS = 7;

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

export function registerAuthBootstrapRoutes(
  app: FastifyInstance,
  ctx: TownServerContext,
): void {
  const loginAttempts = new Map<string, LoginAttemptRecord>();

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

    const existing = await ctx.pool.query<{ count: string }>('SELECT COUNT(*)::text AS count FROM users');
    if (Number(existing.rows[0]?.count ?? '0') > 0) {
      return reply.code(409).send({
        error: 'SETUP_ALREADY_COMPLETED',
        message: 'Owner account already exists',
      });
    }

    const passwordHash = hashPassword(parsed.data.password);
    const userRes = await ctx.pool.query<{ user_id: string; username: string; role: string }>(
      `INSERT INTO users (username, password_hash, role)
       VALUES ($1, $2, 'OWNER')
       RETURNING user_id, username, role`,
      [parsed.data.username, passwordHash],
    );
    const user = userRes.rows[0]!;

    const { token, tokenHash } = createSessionToken();
    const expiresAt = new Date(Date.now() + SESSION_TTL_DAYS * 86_400_000);
    await ctx.pool.query(
      `INSERT INTO auth_sessions (user_id, token_hash, expires_at)
       VALUES ($1, $2, $3)`,
      [user.user_id, tokenHash, expiresAt],
    );

    reply.setCookie(SESSION_COOKIE_NAME, token, {
      httpOnly: true,
      sameSite: 'lax',
      path: '/',
      expires: expiresAt,
      secure: process.env['NODE_ENV'] === 'production',
    });

    return reply.code(201).send({
      ok: true,
      user: { userId: user.user_id, username: user.username, role: user.role },
      token,
    });
  });

  app.post('/api/auth/login', async (request, reply) => {
    const ip = request.ip || 'unknown';
    const now = Date.now();
    const attempt = loginAttempts.get(ip);
    if (attempt && attempt.resetAt > now && attempt.count >= 15) {
      return reply.code(429).send({
        error: 'TOO_MANY_ATTEMPTS',
        message: 'Too many failed login attempts; retry shortly',
      });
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
      const nextCount = attempt && attempt.resetAt > now ? attempt.count + 1 : 1;
      loginAttempts.set(ip, { count: nextCount, resetAt: now + 60_000 });
      return reply.code(401).send({ error: 'INVALID_CREDENTIALS', message: 'Invalid username or password' });
    }

    loginAttempts.delete(ip);
    const { token, tokenHash } = createSessionToken();
    const expiresAt = new Date(Date.now() + SESSION_TTL_DAYS * 86_400_000);
    await ctx.pool.query(
      `INSERT INTO auth_sessions (user_id, token_hash, expires_at)
       VALUES ($1, $2, $3)`,
      [user.user_id, tokenHash, expiresAt],
    );

    reply.setCookie(SESSION_COOKIE_NAME, token, {
      httpOnly: true,
      sameSite: 'lax',
      path: '/',
      expires: expiresAt,
      secure: process.env['NODE_ENV'] === 'production',
    });

    return {
      ok: true,
      user: { userId: user.user_id, username: user.username, role: user.role },
      token,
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

  app.get('/api/config', async () => {
    return ctx.configStore.getSnapshot();
  });

  app.patch('/api/config', async (request, reply) => {
    const parsed = PatchConfigBodySchema.safeParse(request.body);
    if (!parsed.success) {
      return reply.code(400).send({ error: 'INVALID_INPUT', issues: parsed.error.issues });
    }

    const updatedBy = request.townUser?.username ?? 'OWNER';
    let snapshot = await ctx.configStore.getSnapshot();
    if ('key' in parsed.data) {
      snapshot = await ctx.configStore.patchConfig(parsed.data.key, parsed.data.value, updatedBy);
    } else {
      for (const [k, v] of Object.entries(parsed.data.updates)) {
        snapshot = await ctx.configStore.patchConfig(k, v, updatedBy);
      }
    }

    ctx.wsHub.publishVisual('CONFIG_UPDATED', { version: snapshot.version });
    return snapshot;
  });

  app.post('/api/town/emergency-stop', async () => {
    ctx.emergencyStopped = true;
    await ctx.supervisor.shutdownAll();
    ctx.wsHub.publishAlert('EMERGENCY_STOP', {
      emergencyStopped: true,
      ts: new Date().toISOString(),
    });
    return { ok: true, emergencyStopped: true };
  });

  app.post('/api/town/resume', async () => {
    ctx.emergencyStopped = false;
    ctx.wsHub.publishAlert('TOWN_RESUMED', {
      emergencyStopped: false,
      ts: new Date().toISOString(),
    });
    return { ok: true, emergencyStopped: false };
  });
}
