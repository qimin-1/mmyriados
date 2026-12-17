import type { FastifyInstance } from 'fastify';
import type { TownServerContext } from '../context.js';
import {
  diagnoseModelReadiness,
  previewEndpointSwitch,
  previewPermissionImpact,
  probeEndpointHealth,
  testVaultSecretHealth,
} from '../services/v72-endpoint-diagnostics.js';

function asObj(v: unknown): Record<string, unknown> {
  return v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
}

export function registerV72IdentityModelsRoutes(app: FastifyInstance, ctx: TownServerContext): void {
  app.post('/api/permissions/:id/preview', async (request, reply) => {
    const { id } = request.params as { id: string };
    const result = await previewPermissionImpact(ctx.pool, id);
    if (!result) return reply.code(404).send({ error: 'NOT_FOUND' });
    return result;
  });

  app.get('/api/auth/sessions/:id', async (request, reply) => {
    const { id } = request.params as { id: string };
    const res = await ctx.pool.query<Record<string, unknown>>(
      `SELECT session_id, user_id, created_at, expires_at, revoked_at FROM auth_sessions WHERE session_id = $1::uuid`,
      [id],
    );
    if (!res.rows[0]) return reply.code(404).send({ error: 'NOT_FOUND' });
    return { session: res.rows[0] };
  });

  app.get('/api/vault/secrets/:id', async (request, reply) => {
    const { id } = request.params as { id: string };
    const res = await ctx.pool.query<Record<string, unknown>>(
      `SELECT secret_alias, display_name, secret_category, allowed_zone_ids, secret_version, status, rotated_at, created_at
         FROM vault_secret_metadata WHERE secret_alias = $1`,
      [id],
    );
    if (!res.rows[0]) return reply.code(404).send({ error: 'NOT_FOUND' });
    return { secret: res.rows[0] };
  });

  app.patch('/api/vault/secrets/:id', async (request, reply) => {
    const { id } = request.params as { id: string };
    const body = asObj(request.body);
    const res = await ctx.pool.query<Record<string, unknown>>(
      `UPDATE vault_secret_metadata
          SET display_name = COALESCE($2::text, display_name),
              allowed_zone_ids = COALESCE($3::text[], allowed_zone_ids)
        WHERE secret_alias = $1
        RETURNING secret_alias, display_name, secret_category, allowed_zone_ids, secret_version, status`,
      [id, typeof body['displayName'] === 'string' ? body['displayName'] : null, Array.isArray(body['allowedZoneIds']) ? body['allowedZoneIds'] : null],
    );
    if (!res.rows[0]) return reply.code(404).send({ error: 'NOT_FOUND' });
    return { secret: res.rows[0] };
  });

  app.post('/api/vault/secrets/:id/rotate', async (request, reply) => {
    const { id } = request.params as { id: string };
    const body = asObj(request.body);
    const nextSecret = typeof body['secret'] === 'string' ? body['secret'].trim() : '';
    const metaRes = await ctx.pool.query<{
      display_name: string;
      secret_category: string;
      allowed_zone_ids: string[];
    }>(
      `SELECT display_name, secret_category, allowed_zone_ids FROM vault_secret_metadata WHERE secret_alias = $1`,
      [id],
    );
    const meta = metaRes.rows[0];
    if (!meta) return reply.code(404).send({ error: 'NOT_FOUND' });
    if (nextSecret) {
      await ctx.vaultSecrets.upsertSecret({
        secretAlias: id,
        displayName: meta.display_name,
        secretCategory: meta.secret_category,
        allowedZoneIds: meta.allowed_zone_ids ?? [],
        plaintextValue: nextSecret,
      });
    }
    const res = await ctx.pool.query<Record<string, unknown>>(
      `UPDATE vault_secret_metadata SET secret_version = secret_version + 1, rotated_at = NOW(), status = 'ACTIVE'
        WHERE secret_alias = $1 RETURNING secret_alias, secret_version, status, rotated_at, display_name, secret_category, allowed_zone_ids`,
      [id],
    );
    if (!res.rows[0]) return reply.code(404).send({ error: 'NOT_FOUND' });
    return { secret: res.rows[0], rotated: true };
  });

  app.post('/api/vault/secrets/:id/impact', async (request, reply) => {
    const { id } = request.params as { id: string };
    const meta = await ctx.pool.query(`SELECT 1 FROM vault_secret_metadata WHERE secret_alias = $1`, [id]);
    if (meta.rowCount === 0) return reply.code(404).send({ error: 'NOT_FOUND' });
    const eps = await ctx.pool.query<Record<string, unknown>>(
      `SELECT endpoint_id, display_name, base_url, enabled FROM api_endpoints WHERE api_key_vault_ref = $1`,
      [id],
    );
    return { secretAlias: id, impactedEndpoints: eps.rows };
  });

  app.post('/api/vault/secrets/:id/disable', async (request, reply) => {
    const { id } = request.params as { id: string };
    const res = await ctx.pool.query<Record<string, unknown>>(
      `UPDATE vault_secret_metadata SET status = 'DISABLED' WHERE secret_alias = $1 RETURNING secret_alias, status`,
      [id],
    );
    if (!res.rows[0]) return reply.code(404).send({ error: 'NOT_FOUND' });
    return { secret: res.rows[0], disabled: true };
  });

  app.post('/api/vault/secrets/:id/test', async (request, reply) => {
    const { id } = request.params as { id: string };
    const tested = await testVaultSecretHealth(ctx.pool, ctx.vaultCipher, id);
    if (!tested.found) return reply.code(404).send({ error: 'NOT_FOUND' });
    return tested.result;
  });

  app.get('/api/endpoints/:id', async (request, reply) => {
    const { id } = request.params as { id: string };
    const res = await ctx.pool.query<Record<string, unknown>>(
      `SELECT endpoint_id, display_name, protocol_type, base_url, api_key_vault_ref, enabled, status, max_concurrency, priority FROM api_endpoints WHERE endpoint_id = $1`,
      [id],
    );
    if (!res.rows[0]) return reply.code(404).send({ error: 'NOT_FOUND' });
    return { endpoint: res.rows[0] };
  });

  for (const act of ['resume-fetch', 'import-models', 'probe', 'enable', 'disable', 'preview-switch'] as const) {
    app.post(`/api/endpoints/:id/${act}`, async (request, reply) => {
      const { id } = request.params as { id: string };
      if (act === 'enable' || act === 'disable') {
        const res = await ctx.pool.query<Record<string, unknown>>(
          `UPDATE api_endpoints SET enabled = $2, updated_at = NOW() WHERE endpoint_id = $1 RETURNING *`,
          [id, act === 'enable'],
        );
        if (!res.rows[0]) return reply.code(404).send({ error: 'NOT_FOUND' });
        return { endpoint: res.rows[0], action: act };
      }
      if (act === 'import-models') {
        const rawBody = asObj(request.body);
        const rawList = Array.isArray(rawBody['models'])
          ? (rawBody['models'] as unknown[])
          : Array.isArray(rawBody['order'])
            ? (rawBody['order'] as unknown[])
            : [];
        const models = rawList
          .map((m) =>
            typeof m === 'string'
              ? { id: m.trim(), modelId: m.trim() }
              : m && typeof m === 'object'
                ? m
                : null,
          )
          .filter((m): m is Record<string, unknown> => Boolean(m && (m as Record<string, unknown>)['id']));
        await ctx.pool.query(
          `UPDATE api_endpoints SET available_models_cache = $2::jsonb, updated_at = NOW() WHERE endpoint_id = $1`,
          [id, JSON.stringify(models)],
        );
        return { endpointId: id, importedCount: models.length, status: 'STAGED' };
      }
      if (act === 'probe') {
        const probed = await probeEndpointHealth(ctx.pool, ctx.vaultCipher, id);
        if (!probed.found) return reply.code(404).send({ error: 'NOT_FOUND' });
        return probed.payload;
      }
      if (act === 'preview-switch') {
        const prev = await previewEndpointSwitch(ctx.pool, id);
        if (!prev.found) return reply.code(404).send({ error: 'NOT_FOUND' });
        return prev.payload;
      }
      // resume-fetch
      try {
        const models = await ctx.modelRouter.fetchUpstreamModels(id, 4000);
        return { endpointId: id, action: 'resume-fetch', ok: true, discoveredCount: models.length, models };
      } catch (err) {
        return reply.code(502).send({
          endpointId: id,
          action: 'resume-fetch',
          ok: false,
          error: 'UPSTREAM_UNREACHABLE',
          message: err instanceof Error ? err.message.slice(0, 120) : 'fetch failed',
        });
      }
    });
  }

  app.get('/api/models/:id', async (request, reply) => {
    const { id } = request.params as { id: string };
    const res = await ctx.pool.query<Record<string, unknown>>(`SELECT * FROM api_models WHERE model_id = $1`, [id]);
    if (!res.rows[0]) return reply.code(404).send({ error: 'NOT_FOUND' });
    return { model: res.rows[0] };
  });

  app.post('/api/models/:id/diagnostic-preview', async (request, reply) => {
    const { id } = request.params as { id: string };
    const diag = await diagnoseModelReadiness(ctx.pool, ctx.vaultCipher, id);
    if (!diag.found) return reply.code(404).send({ error: 'NOT_FOUND' });
    return diag.payload;
  });

  for (const act of ['enable', 'disable'] as const) {
    app.post(`/api/models/:id/${act}`, async (request, reply) => {
      const { id } = request.params as { id: string };
      const res = await ctx.pool.query<Record<string, unknown>>(
        `UPDATE api_models SET enabled = $2, updated_at = NOW() WHERE model_id = $1 RETURNING *`,
        [id, act === 'enable'],
      );
      if (!res.rows[0]) return reply.code(404).send({ error: 'NOT_FOUND' });
      return { model: res.rows[0] };
    });
  }

  app.post('/api/models/reorder', async (request) => {
    const ids = Array.isArray(asObj(request.body)['modelIds'])
      ? (asObj(request.body)['modelIds'] as unknown[]).map(String)
      : Array.isArray(asObj(request.body)['order'])
        ? (asObj(request.body)['order'] as unknown[]).map(String)
        : [];
    for (let i = 0; i < ids.length; i += 1) {
      await ctx.pool.query(`UPDATE api_models SET priority_weight = $2 WHERE model_id = $1`, [ids[i], 100 - i]).catch(() => undefined);
    }
    return { reordered: ids.length };
  });

  app.post('/api/models/compare', async (request) => {
    const body = asObj(request.body);
    const rawIds = Array.isArray(body['modelIds'])
      ? (body['modelIds'] as unknown[])
      : Array.isArray(body['targetRef'])
        ? (body['targetRef'] as unknown[])
        : typeof body['targetRef'] === 'string'
          ? body['targetRef'].split(/[\n,，]/)
          : typeof body['modelId'] === 'string'
            ? [body['modelId']]
            : [];
    const ids = rawIds.map((x) => String(x).trim()).filter(Boolean);
    const res = ids.length
      ? await ctx.pool.query<Record<string, unknown>>(`SELECT * FROM api_models WHERE model_id = ANY($1::text[])`, [ids])
      : await ctx.pool.query<Record<string, unknown>>(`SELECT * FROM api_models LIMIT 10`);
    return { models: res.rows };
  });

  app.post('/api/quota/reserve-grant', async (request) => {
    const body = asObj(request.body);
    const tokens = Math.max(0, Number(body['tokens'] ?? body['amount'] ?? 0));
    const scopeId = String(body['scopeId'] ?? 'GLOBAL');
    const ledgerDate = String(body['ledgerDate'] ?? new Date().toISOString().slice(0, 10));
    await ctx.pool.query(
      `UPDATE quota_ledgers SET reserved_tokens = reserved_tokens + $3, updated_at = NOW()
        WHERE scope_id = $1 AND ledger_date = $2::date`,
      [scopeId, ledgerDate, tokens],
    ).catch(() => undefined);
    const res = await ctx.pool.query<Record<string, unknown>>(
      `SELECT * FROM quota_ledgers WHERE scope_id = $1 ORDER BY ledger_date DESC LIMIT 1`,
      [scopeId],
    );
    return { ledger: res.rows[0] ?? null, grantedTokens: tokens };
  });
}
