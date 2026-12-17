/**
 * Shared edge device pairing, exchange, refresh, and replacement logic.
 * Used by both legacy `/api/edge/*` and V7.2 `/api/devices/*` routes.
 */
import { createHash, randomBytes } from 'node:crypto';
import type { Pool } from 'pg';
import type { TownWebSocketHub } from '../ws/town-hub.js';

const PAIRING_TTL_MS = 10 * 60 * 1000;
const PAIRING_CHARS = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const SECRET_BYTES = 32;

function sha256Hex(v: string): string {
  return createHash('sha256').update(v).digest('hex');
}

function generatePairingCode(len = 6): string {
  const bytes = randomBytes(len);
  let out = '';
  for (let i = 0; i < len; i += 1) {
    out += PAIRING_CHARS[bytes[i]! % PAIRING_CHARS.length];
  }
  return out;
}

export async function issueDevicePairingCode(
  pool: Pool,
  input: { readonly deviceType: string; readonly requestedScopes?: string[] },
): Promise<{ pairingCode: string; deviceType: string; expiresAt: string }> {
  const code = generatePairingCode(6);
  const expiresAt = new Date(Date.now() + PAIRING_TTL_MS);
  await pool.query(
    `INSERT INTO edge_pairing_tokens (device_type, pairing_code_hash, status, expires_at, requested_scopes)
     VALUES ($1, $2, 'PENDING', $3, $4::jsonb)`,
    [input.deviceType, sha256Hex(code), expiresAt, JSON.stringify(input.requestedScopes ?? ['edge.telemetry', 'approvals.read'])],
  );
  return { pairingCode: code, deviceType: input.deviceType, expiresAt: expiresAt.toISOString() };
}

export async function exchangeDevicePairingCode(
  pool: Pool,
  input: {
    readonly deviceId: string;
    readonly deviceType: string;
    readonly pairingCode: string;
    readonly label?: string;
    readonly capability?: Record<string, unknown>;
  },
): Promise<
  | { ok: true; deviceId: string; deviceType: string; clientSecret: string; credential: string; instance: Record<string, unknown> }
  | { ok: false; statusCode: number; error: string }
> {
  const codeHash = sha256Hex(input.pairingCode.toUpperCase().trim());
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const row = await client.query<{ token_id: string; device_type: string }>(
      `SELECT token_id, device_type
         FROM edge_pairing_tokens
        WHERE pairing_code_hash = $1 AND status = 'PENDING' AND expires_at > NOW()
        FOR UPDATE`,
      [codeHash],
    );
    if (row.rowCount === 0) {
      await client.query('ROLLBACK');
      return { ok: false, statusCode: 404, error: 'INVALID_OR_EXPIRED_CODE' };
    }
    if (row.rows[0]!.device_type !== input.deviceType) {
      await client.query('ROLLBACK');
      return { ok: false, statusCode: 409, error: 'DEVICE_TYPE_MISMATCH' };
    }

    const clientSecret = randomBytes(SECRET_BYTES).toString('hex');
    const tokenId = row.rows[0]!.token_id;
    const existingInst = await client.query<{ instance_id: string }>(
      `SELECT instance_id FROM device_instances WHERE device_id = $1 LIMIT 1`,
      [input.deviceId],
    );
    const instRes = existingInst.rows[0]
      ? await client.query<Record<string, unknown>>(
          `UPDATE device_instances
              SET device_type = $2, label = $3, state = 'ACTIVE', allowed = '{"paired":true}'::jsonb, revoked_at = NULL,
                  pairing_id = $4::uuid, last_seen = NOW(), updated_at = NOW()
            WHERE instance_id = $1::uuid RETURNING *`,
          [existingInst.rows[0].instance_id, input.deviceType, input.label ?? input.deviceId, tokenId],
        )
      : await client.query<Record<string, unknown>>(
          `INSERT INTO device_instances (device_id, device_type, label, identity_ref, capability, allowed, state, pairing_id, last_seen)
           VALUES ($1, $2, $3, $4, $5::jsonb, '{"paired":true}'::jsonb, 'ACTIVE', $6::uuid, NOW()) RETURNING *`,
          [input.deviceId, input.deviceType, input.label ?? input.deviceId, `edge:${input.deviceId}`, JSON.stringify(input.capability ?? {}), tokenId],
        );
    const instanceId = String(instRes.rows[0]?.['instance_id'] ?? '');
    await client.query(
      `UPDATE edge_pairing_tokens
          SET device_id = $2, client_secret_hash = $3, status = 'PAIRED', paired_at = NOW(), instance_id = NULLIF($4, '')::uuid
        WHERE token_id = $1`,
      [tokenId, input.deviceId, sha256Hex(clientSecret), instanceId],
    );
    await client.query(
      `INSERT INTO perception_hot_states (device_id, device_type, online_status)
       VALUES ($1, $2, 'OFFLINE')
       ON CONFLICT (device_id) DO UPDATE SET device_type = EXCLUDED.device_type`,
      [input.deviceId, input.deviceType],
    );
    await client.query('COMMIT');
    return {
      ok: true,
      deviceId: input.deviceId,
      deviceType: input.deviceType,
      clientSecret,
      credential: `${input.deviceId}:${clientSecret}`,
      instance: instRes.rows[0] ?? {},
    };
  } catch (err) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw err;
  } finally {
    client.release();
  }
}

export async function refreshOrReplaceDevice(
  pool: Pool,
  wsHub: Pick<TownWebSocketHub, 'disconnectDevice' | 'edgeSocketFor' | 'publishAlert'>,
  id: string,
  action: 'refresh' | 'replace',
): Promise<{ found: boolean; device?: Record<string, unknown>; replacementPairing?: { pairingCode: string; expiresAt: string } }> {
  const existing = await pool.query<Record<string, unknown>>(
    `SELECT * FROM device_instances WHERE instance_id::text = $1 OR device_id = $1 LIMIT 1`,
    [id],
  );
  const dev = existing.rows[0];
  if (!dev) return { found: false };
  const deviceId = String(dev['device_id']);
  const deviceType = String(dev['device_type'] ?? 'ANDROID_HANDSET');

  if (action === 'refresh') {
    const upd = await pool.query<Record<string, unknown>>(
      `UPDATE device_instances SET last_seen = NOW(), updated_at = NOW() WHERE device_id = $1 RETURNING *`,
      [deviceId],
    );
    const sock = wsHub.edgeSocketFor(deviceId);
    if (sock && sock.readyState === 1) {
      sock.send(JSON.stringify({ type: 'EDGE_POLICY_CHANGED', payload: { deviceId, refreshedAt: new Date().toISOString() } }));
    }
    return { found: true, device: upd.rows[0] };
  }

  const pairing = await issueDevicePairingCode(pool, { deviceType });
  await pool.query(
    `UPDATE edge_pairing_tokens SET status = 'REVOKED', client_secret_hash = NULL WHERE device_id = $1 AND status = 'PAIRED'`,
    [deviceId],
  );
  const upd = await pool.query<Record<string, unknown>>(
    `UPDATE device_instances SET state = 'REVOKED', revoked_at = NOW(), updated_at = NOW() WHERE device_id = $1 RETURNING *`,
    [deviceId],
  );
  wsHub.disconnectDevice(deviceId);
  return {
    found: true,
    device: upd.rows[0],
    replacementPairing: { pairingCode: pairing.pairingCode, expiresAt: pairing.expiresAt },
  };
}
