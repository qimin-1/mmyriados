/**
 * Edge device pairing (spec 10.3).
 *
 * Threat model: the pairing code is a bearer credential for "become a device".
 * It is therefore short-lived, single-use, stored hashed, and rate-limited per
 * source address. The long-lived client secret likewise never touches the DB in
 * plaintext.
 */
import { randomBytes } from 'node:crypto';
import { createHash } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import type { TownServerContext } from '../context.js';
import { EdgeCommandDispatcher } from '../services/edge-command-dispatch.js';
import { IpFailureRateLimiter, clientIpFor } from '../services/rate-limiter.js';

const PAIRING_TTL_MS = 10 * 60 * 1000;
const SECRET_BYTES = 24;

const DeviceTypeSchema = z.enum([
  'ANDROID_PIXEL_APP',
  'LINUX_DAEMON',
  'WIN_DAEMON',
  'HOME_ASSISTANT',
]);

const CreateCodeSchema = z.object({
  deviceType: DeviceTypeSchema,
  deviceLabel: z.string().trim().max(64).optional(),
});

/**
 * Pairing is unauthenticated by necessity, so the code itself is the only
 * secret: 15 failed attempts per IP per minute is far above a human mistyping an
 * 8-character code and far below what guessing needs.
 */
const pairLimiter = new IpFailureRateLimiter();

const PairSchema = z.object({
  pairingCode: z.string().trim().min(4).max(64),
  deviceId: z.string().trim().min(1).max(64),
  deviceType: DeviceTypeSchema,
});

function sha256Hex(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

export function registerEdgePairingRoutes(
  app: FastifyInstance,
  ctx: TownServerContext,
): void {
  // Owner issues a short code; the operator reads it out of the UI and types it
  // into the daemon. Kept deliberately short so it is walkable by hand.
  app.post('/api/edge/pairing-code', async (request, reply) => {
    const parsed = CreateCodeSchema.safeParse(request.body);
    if (!parsed.success) {
      return reply.code(400).send({ error: 'INVALID_INPUT', issues: parsed.error.issues });
    }

    const code = randomBytes(4).toString('hex').toUpperCase();
    const expiresAt = new Date(Date.now() + PAIRING_TTL_MS);

    await ctx.pool.query(
      `INSERT INTO edge_pairing_tokens
         (device_type, pairing_code_hash, status, expires_at)
       VALUES ($1, $2, 'PENDING', $3)`,
      [parsed.data.deviceType, sha256Hex(code), expiresAt],
    );

    return reply.code(201).send({
      ok: true,
      pairingCode: code,
      deviceType: parsed.data.deviceType,
      expiresAt: expiresAt.toISOString(),
      // The code is shown once; it is not recoverable afterwards.
      note: 'Enter this code in the device daemon within 10 minutes.',
    });
  });

  // Public: the device exchanges the code for its long-lived credential.
  app.post('/api/edge/pair', async (request, reply) => {
    const sourceIp = clientIpFor(request, false);
    const decision = pairLimiter.check(sourceIp);
    if (!decision.allowed) {
      return reply
        .code(429)
        .header('Retry-After', String(decision.retryAfterSec ?? 60))
        .send({ error: 'RATE_LIMITED', message: 'Too many failed pairing attempts' });
    }

    const parsed = PairSchema.safeParse(request.body);
    if (!parsed.success) {
      return reply.code(400).send({ error: 'INVALID_INPUT', issues: parsed.error.issues });
    }

    const codeHash = sha256Hex(parsed.data.pairingCode.toUpperCase());
    const client = await ctx.pool.connect();
    try {
      await client.query('BEGIN');
      // Row lock: two devices racing the same code must not both succeed.
      const row = await client.query<{ token_id: string; device_type: string }>(
        `SELECT token_id, device_type
           FROM edge_pairing_tokens
          WHERE pairing_code_hash = $1
            AND status = 'PENDING'
            AND expires_at > NOW()
          FOR UPDATE`,
        [codeHash],
      );
      if (row.rowCount === 0) {
        await client.query('ROLLBACK');
        // Count the attempt *after* the rollback so a failed pairing never holds
        // the transaction open while the limiter bookkeeping runs.
        pairLimiter.recordFailure(sourceIp);
        return reply.code(404).send({ error: 'INVALID_OR_EXPIRED_CODE' });
      }
      if (row.rows[0]!.device_type !== parsed.data.deviceType) {
        await client.query('ROLLBACK');
        return reply.code(409).send({ error: 'DEVICE_TYPE_MISMATCH' });
      }

      const clientSecret = randomBytes(SECRET_BYTES).toString('hex');
      await client.query(
        `UPDATE edge_pairing_tokens
            SET device_id = $2,
                client_secret_hash = $3,
                status = 'PAIRED',
                paired_at = NOW()
          WHERE token_id = $1`,
        [row.rows[0]!.token_id, parsed.data.deviceId, sha256Hex(clientSecret)],
      );
      await client.query(
        `INSERT INTO perception_hot_states (device_id, device_type, online_status)
         VALUES ($1, $2, 'OFFLINE')
         ON CONFLICT (device_id) DO UPDATE
           SET device_type = EXCLUDED.device_type`,
        [parsed.data.deviceId, parsed.data.deviceType],
      );
      await client.query('COMMIT');

      // Returned exactly once; only the hash is persisted.
      pairLimiter.recordSuccess(sourceIp);
      return reply.code(201).send({
        ok: true,
        deviceId: parsed.data.deviceId,
        deviceType: parsed.data.deviceType,
        clientSecret,
        credential: `${parsed.data.deviceId}:${clientSecret}`,
      });
    } catch (err) {
      await client.query('ROLLBACK').catch(() => undefined);
      const message = err instanceof Error ? err.message : 'pairing failed';
      return reply.code(500).send({ error: 'PAIRING_FAILED', message: ctx.scrubber.scrub(message) });
    } finally {
      client.release();
    }
  });

  /**
   * Renews a paired device's client secret.
   *
   * The old secret is replaced in the same statement that writes the new one, so
   * a rotation is all-or-nothing. The caller proves possession of the current
   * credential by reaching this route at all (the auth hook verified it), and the
   * response carries the new secret exactly once.
   */
  app.post('/api/edge/device/rotate', async (request, reply) => {
    const user = request.townUser;
    if (!user?.isPairedDevice) {
      return reply.code(403).send({ error: 'NOT_A_DEVICE' });
    }
    // `device:<id>` is how the hook names a device identity; the id is what the
    // pairing row is keyed by.
    const deviceId = user.username;
    const clientSecret = randomBytes(SECRET_BYTES).toString('hex');
    const res = await ctx.pool.query(
      `UPDATE edge_pairing_tokens
          SET client_secret_hash = $2
        WHERE device_id = $1 AND status = 'PAIRED'
        RETURNING device_id, device_type`,
      [deviceId, sha256Hex(clientSecret)],
    );
    if (res.rowCount === 0) {
      return reply.code(404).send({ error: 'DEVICE_NOT_PAIRED' });
    }
    const row = res.rows[0] as { device_id: string; device_type: string };
    return {
      ok: true,
      deviceId: row.device_id,
      deviceType: row.device_type,
      clientSecret,
      credential: `${row.device_id}:${clientSecret}`,
    };
  });

  app.get('/api/edge/devices', async () => {
    // Pairing rows say a device *was* entrusted; hot state says whether it is
    // still reachable. The console needs both, and an absent hot row must read as
    // OFFLINE rather than being guessed.
    const res = await ctx.pool.query(
      `SELECT t.device_id,
              t.device_type,
              t.paired_at,
              t.created_at,
              h.online_status,
              h.latest_metrics,
              h.last_seen_at
         FROM edge_pairing_tokens t
         LEFT JOIN perception_hot_states h ON h.device_id = t.device_id
        WHERE t.status = 'PAIRED'
        ORDER BY t.paired_at DESC NULLS LAST`,
    );
    const devices = res.rows.map((row) => ({
      ...row,
      online_status: row.online_status === 'ONLINE' ? 'ONLINE' : 'OFFLINE',
      latest_metrics: row.latest_metrics ?? {},
    }));
    return { devices };
  });

  /**
   * WP-07: forwards one whitelisted command to a connected device.
   *
   * Gated three ways: the command name must be forwardable, autonomy mode must
   * permit remote action, and a zone-scoped command needs a live lease. The reply
   * carries the requestId the device will echo back in EDGE_CMD_RES.
   */
  app.post('/api/edge/devices/:id/command', async (request, reply) => {
    const { id } = request.params as { id: string };
    const parsed = z
      .object({
        command: z.string().trim().min(1).max(64),
        args: z.record(z.unknown()).optional(),
        zoneId: z.string().trim().min(1).max(64).optional(),
      })
      .safeParse(request.body ?? {});
    if (!parsed.success) {
      return reply.code(400).send({ error: 'INVALID_INPUT', issues: parsed.error.issues });
    }

    const autonomy = String(
      await ctx.configStore.getValue('global.autonomy_mode').catch(() => 'FULL_OPEN_SANDBOX'),
    );
    const dispatcher = new EdgeCommandDispatcher({
      pool: ctx.pool,
      autonomyMode: () => autonomy,
      socketFor: (deviceId: string) => ctx.wsHub.edgeSocketFor(deviceId),
      publishAlert: (kind: string, frame: Record<string, unknown>) =>
        ctx.wsHub.publishAlert(kind, frame),
    });

    const outcome = await dispatcher.dispatch({
      deviceId: id,
      command: parsed.data.command,
      args: parsed.data.args,
      ...(parsed.data.zoneId ? { zoneId: parsed.data.zoneId } : {}),
    });

    if (!outcome.ok) {
      const status =
        outcome.error === 'DEVICE_NOT_CONNECTED'
          ? 409
          : outcome.error.startsWith('AUTONOMY_MODE') ||
              outcome.error === 'NO_ACTIVE_LEASE' ||
              outcome.error === 'COMMAND_NOT_FORWARDABLE'
            ? 403
            : 400;
      return reply.code(status).send({ error: outcome.error, detail: outcome.detail });
    }

    return { ok: true, requestId: outcome.requestId, deviceId: id, command: parsed.data.command };
  });

  app.post('/api/edge/devices/:id/revoke', async (request, reply) => {
    const { id } = request.params as { id: string };
    const res = await ctx.pool.query(
      `UPDATE edge_pairing_tokens
          SET status = 'REVOKED', client_secret_hash = NULL
        WHERE device_id = $1 AND status = 'PAIRED'`,
      [id],
    );
    if (res.rowCount === 0) {
      return reply.code(404).send({ error: 'NOT_FOUND' });
    }

    // Clearing the credential does not cut an already-open socket; the message loop
    // never re-checks the pairing row, so the socket has to be closed here.
    ctx.wsHub.disconnectDevice(id);
    return { ok: true, revoked: id };
  });
}
