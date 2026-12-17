/**
 * Real DB & bounded network diagnostics for permissions, vault secrets, endpoints, and models.
 */
import type { Pool } from 'pg';
import type { TownServerContext } from '../context.js';

export async function previewPermissionImpact(pool: Pool, grantId: string): Promise<Record<string, unknown> | null> {
  const grantRes = await pool.query<Record<string, unknown>>(`SELECT * FROM policy_grants WHERE grant_id = $1::uuid`, [grantId]);
  const grant = grantRes.rows[0];
  if (!grant) return null;
  const subjectRef = String(grant['subject_ref'] ?? '');
  const [agentsRes, approvalsRes, zonesRes] = await Promise.all([
    pool.query<{ cnt: string }>(`SELECT COUNT(*)::text AS cnt FROM agents WHERE agent_id = $1 OR retired_at IS NULL`, [subjectRef]),
    pool.query<{ cnt: string }>(`SELECT COUNT(*)::text AS cnt FROM approval_requests WHERE status = 'PENDING' AND ($1 = '*' OR agent_id = $1 OR zone_id = $1)`, [subjectRef]),
    pool.query<{ cnt: string }>(`SELECT COUNT(*)::text AS cnt FROM zones WHERE zone_id = $1 OR retired_at IS NULL`, [subjectRef]),
  ]);
  return {
    preview: grant,
    impactCount: Number(approvalsRes.rows[0]?.cnt ?? 0) + Number(agentsRes.rows[0]?.cnt ?? 0),
    pendingApprovals: Number(approvalsRes.rows[0]?.cnt ?? 0),
    activeZones: Number(zonesRes.rows[0]?.cnt ?? 0),
  };
}

export async function testVaultSecretHealth(
  pool: Pool,
  vaultCipher: TownServerContext['vaultCipher'],
  alias: string,
): Promise<{ found: boolean; result?: Record<string, unknown> }> {
  const rowRes = await pool.query<Record<string, unknown>>(
    `SELECT secret_alias, display_name, secret_category, allowed_zone_ids, secret_version, status
       FROM vault_secret_metadata WHERE secret_alias = $1`,
    [alias],
  );
  const meta = rowRes.rows[0];
  if (!meta) return { found: false };
  const all = vaultCipher.readAll();
  const hasPlaintext = typeof all[alias] === 'string' && all[alias].trim().length > 0;
  const eps = await pool.query<{ endpoint_id: string; display_name: string; enabled: boolean }>(
    `SELECT endpoint_id, display_name, enabled FROM api_endpoints WHERE api_key_vault_ref = $1`,
    [alias],
  );
  const active = String(meta['status'] ?? 'ACTIVE') === 'ACTIVE';
  return {
    found: true,
    result: {
      secretAlias: alias,
      status: meta['status'],
      secretVersion: Number(meta['secret_version'] ?? 1),
      decryptable: hasPlaintext,
      reachable: active && hasPlaintext,
      boundEndpoints: eps.rows,
      plaintextExposed: false,
    },
  };
}

export async function probeEndpointHealth(
  pool: Pool,
  vaultCipher: TownServerContext['vaultCipher'],
  endpointId: string,
): Promise<{ found: boolean; payload?: Record<string, unknown> }> {
  const epRes = await pool.query<Record<string, unknown>>(`SELECT * FROM api_endpoints WHERE endpoint_id = $1`, [endpointId]);
  const ep = epRes.rows[0];
  if (!ep) return { found: false };
  const baseUrl = String(ep['base_url'] ?? '').replace(/\/$/, '');
  const vaultRef = String(ep['api_key_vault_ref'] ?? '');
  const secretVal = vaultCipher.readAll()[vaultRef] ?? '';
  if (!secretVal) {
    return {
      found: true,
      payload: { endpoint: ep, action: 'probe', ok: false, reachable: false, reason: 'SECRET_MISSING_OR_EMPTY' },
    };
  }
  const started = Date.now();
  try {
    const resp = await fetch(`${baseUrl}/models`, {
      method: 'GET',
      headers: { Authorization: `Bearer ${secretVal}` },
      signal: AbortSignal.timeout(4000),
    });
    const latencyMs = Date.now() - started;
    const ok = resp.status >= 200 && resp.status < 500;
    await pool.query(
      `UPDATE api_endpoints SET status = $2, updated_at = NOW() WHERE endpoint_id = $1`,
      [endpointId, ok ? 'HEALTHY' : 'DEGRADED'],
    ).catch(() => undefined);
    return {
      found: true,
      payload: { endpoint: ep, action: 'probe', ok, reachable: ok, statusCode: resp.status, latencyMs },
    };
  } catch (err) {
    const latencyMs = Date.now() - started;
    return {
      found: true,
      payload: {
        endpoint: ep,
        action: 'probe',
        ok: false,
        reachable: false,
        latencyMs,
        reason: err instanceof Error ? err.message.slice(0, 120) : 'UNREACHABLE',
      },
    };
  }
}

export async function previewEndpointSwitch(pool: Pool, endpointId: string): Promise<{ found: boolean; payload?: Record<string, unknown> }> {
  const epRes = await pool.query<Record<string, unknown>>(`SELECT * FROM api_endpoints WHERE endpoint_id = $1`, [endpointId]);
  if (!epRes.rows[0]) return { found: false };
  const modelsRes = await pool.query<{ model_id: string; model_name: string; enabled: boolean }>(
    `SELECT model_id, model_name, enabled FROM api_models WHERE endpoint_id = $1`,
    [endpointId],
  );
  const modelIds = modelsRes.rows.map((m) => m.model_id);
  const [agentsRes, tasksRes] = await Promise.all([
    modelIds.length > 0
      ? pool.query<{ agent_id: string }>(`SELECT agent_id FROM agents WHERE preferred_model_id = ANY($1::text[])`, [modelIds])
      : Promise.resolve({ rows: [] as Array<{ agent_id: string }> }),
    pool.query<{ cnt: string }>(`SELECT COUNT(*)::text AS cnt FROM tasks WHERE status IN ('QUEUED','DISPATCHED','RUNNING')`),
  ]);
  return {
    found: true,
    payload: {
      endpoint: epRes.rows[0],
      action: 'preview-switch',
      impactedModels: modelsRes.rows,
      impactedAgents: agentsRes.rows.map((a) => a.agent_id),
      activeTasksCount: Number(tasksRes.rows[0]?.cnt ?? 0),
    },
  };
}

export async function diagnoseModelReadiness(
  pool: Pool,
  vaultCipher: TownServerContext['vaultCipher'],
  modelId: string,
): Promise<{ found: boolean; payload?: Record<string, unknown> }> {
  const mRes = await pool.query<Record<string, unknown>>(
    `SELECT m.*, e.base_url, e.api_key_vault_ref, e.enabled AS ep_enabled, e.cooldown_until, e.status AS ep_status
       FROM api_models m
       JOIN api_endpoints e ON e.endpoint_id = m.endpoint_id
      WHERE m.model_id = $1`,
    [modelId],
  );
  const row = mRes.rows[0];
  if (!row) return { found: false };
  const vaultRef = String(row['api_key_vault_ref'] ?? '');
  const hasSecret = Boolean(vaultCipher.readAll()[vaultRef]);
  const [priceRes, poolRes] = await Promise.all([
    pool.query<{ cnt: string }>(
      `SELECT COUNT(*)::text AS cnt FROM model_prices WHERE model_id = $1 AND starts_at <= NOW() AND (ends_at IS NULL OR ends_at > NOW())`,
      [modelId],
    ).catch(() => ({ rows: [{ cnt: '0' }] })),
    pool.query<{ cnt: string }>(
      `SELECT COUNT(*)::text AS cnt FROM credential_pools WHERE alias_ref = $1 AND enabled = TRUE`,
      [vaultRef],
    ).catch(() => ({ rows: [{ cnt: '0' }] })),
  ]);
  const inCooldown = row['cooldown_until'] ? new Date(String(row['cooldown_until'])).getTime() > Date.now() : false;
  const checks = [
    { name: 'AUTH_SECRET', ok: hasSecret },
    { name: 'ENDPOINT_HEALTH', ok: Boolean(row['ep_enabled']) && !inCooldown },
    { name: 'PRICE_REGISTERED', ok: Number(priceRes.rows[0]?.cnt ?? 0) > 0 },
    { name: 'CREDENTIAL_POOL', ok: Number(poolRes.rows[0]?.cnt ?? 0) > 0 || hasSecret },
    { name: 'CAPABILITIES', ok: Boolean(row['enabled']) },
  ];
  return {
    found: true,
    payload: {
      model: row,
      checks,
      ready: checks.filter((c) => ['AUTH_SECRET', 'ENDPOINT_HEALTH', 'CAPABILITIES'].includes(c.name)).every((c) => c.ok),
    },
  };
}
