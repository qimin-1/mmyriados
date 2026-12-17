import { getOwnerDateString, type QuotaScopeType } from '@ai-town/model-router';
import {
  ModelKindSchema,
  ProtocolTypeSchema,
  ThinkingCapabilitySchema,
  ThinkingGearSchema,
} from '@ai-town/shared-types';
import type { FastifyInstance, FastifyReply } from 'fastify';
import { z } from 'zod';
import { checkModelEndpointUrl } from '../services/configured-url-guard.js';
import type { TownServerContext } from '../context.js';
import { clearModelBindings } from '../services/model-fallback.js';
import { registerModelNode, trySyncEndpointCascade } from '../services/vault-nexus-cascade.js';
import { reindexEmbeddingsAfterModelChange } from '../services/embedding-reindex.js';
import { releaseStaleQuotaSuspendedAgents } from '../services/quota-lifecycle.js';

/**
 * Re-indexes embeddings after a model write, without failing the request.
 *
 * Every write that can change which EMBEDDING model is active has to reach this:
 * the halfvec index is built for one width, and a change that is not followed by
 * a rebuild leaves retrieval on a sequential scan with no error anywhere.
 */
async function reindexQuietly(ctx: TownServerContext): Promise<void> {
  try {
    await reindexEmbeddingsAfterModelChange({
      pool: ctx.pool,
      embed: async (texts) => {
        const out: Array<readonly number[] | null> = [];
        for (const text of texts) {
          out.push(await ctx.embedQuery(text).catch(() => null));
        }
        return out;
      },
      ...(ctx.wsHub ? { publishAlert: (kind: string, frame: Record<string, unknown>) => ctx.wsHub.publishAlert(kind, frame) } : {}),
      systemConfigs: ctx.configStore,
    });
  } catch {
    // Reported through the alert stream inside the service; a model write that
    // already committed must not be turned into a failure here.
  }
}

const EndpointUrlSchema = z
  .string()
  .url()
  .superRefine((value, ctx) => {
    /*
     * An endpoint URL is called by the server, so `file:`, a URL with embedded
     * credentials, or the cloud metadata address must not be accepted. Loopback and
     * LAN stay allowed on purpose: self-hosted models and the test mock live there.
     */
    const checked = checkModelEndpointUrl(value);
    if (!checked.ok) {
      ctx.addIssue({ code: 'custom', message: checked.reason ?? 'unsupported endpoint URL' });
    }
  });

const CreateEndpointSchema = z.object({
  endpoint_id: z.string().min(1).max(64),
  display_name: z.string().min(1).max(128),
  protocol_type: ProtocolTypeSchema,
  base_url: EndpointUrlSchema,
  api_key_vault_ref: z.string().min(1).max(128),
  max_concurrency: z.number().int().min(1).max(100).optional(),
  stagger_jitter_ms: z.number().int().min(0).max(10000).optional(),
  daily_virtual_quota: z.number().int().positive().optional(),
  enabled: z.boolean().optional(),
});

const UpdateEndpointSchema = CreateEndpointSchema.omit({ endpoint_id: true }).partial();

const CreateModelSchema = z.object({
  model_id: z.string().min(1).max(96),
  endpoint_id: z.string().min(1).max(64),
  model_name: z.string().min(1).max(128),
  model_kind: ModelKindSchema.optional(),
  embedding_dim: z.number().int().min(256).max(4000).nullable().optional(),
  routing_tags: z.array(z.string()).optional(),
  priority_weight: z.number().int().optional(),
  thinking_capability: ThinkingCapabilitySchema.optional(),
  supported_thinking_gears: z.array(ThinkingGearSchema).optional(),
  preserve_reasoning_field: z.boolean().optional(),
  supports_tool_calling: z.boolean().optional(),
  physical_context_limit: z.number().int().positive().optional(),
  override_thinking_level: ThinkingGearSchema.nullable().optional(),
  override_context_window: z.number().int().positive().nullable().optional(),
  enabled: z.boolean().optional(),
});

const UpdateModelSchema = CreateModelSchema.omit({ model_id: true, endpoint_id: true }).partial();

const UpsertVaultSecretSchema = z.object({
  secretAlias: z.string().min(1).max(96),
  displayName: z.string().min(1).max(128),
  secretCategory: z.string().min(1).max(32).default('LLM_API_KEY'),
  allowedZoneIds: z.array(z.string()).default(['zone.vault']),
  plaintextValue: z.string().min(1),
});

const QuotaTopupSchema = z.object({
  scopeType: z.enum(['ENDPOINT', 'ZONE', 'MAYOR_RESERVE_POOL', 'SYSTEM_OVERHEAD']),
  scopeId: z.string().min(1).max(64),
  topupTokens: z.number().int().positive().optional(),
  virtualLimitTokens: z.number().int().positive().optional(),
});

const QuotaResetSchema = z.object({
  scopeType: z.enum(['ENDPOINT', 'ZONE', 'MAYOR_RESERVE_POOL', 'SYSTEM_OVERHEAD']),
  scopeId: z.string().min(1).max(64),
});

/**
 * Postgres unique_violation (SQLSTATE 23505). Duplicates are a client error
 * (409), not a server fault; without this the route surfaces an opaque 500.
 */
function isUniqueViolation(err: unknown): boolean {
  return (
    typeof err === 'object' &&
    err !== null &&
    (err as { code?: unknown }).code === '23505'
  );
}

/**
 * Chain #1: re-points the causal graph after an endpoint or secret changed.
 *
 * The cascade is fire-and-reported: a graph outage must not fail a config change
 * the owner already made, and the probe budget is capped inside the service.
 */
async function cascadeEndpointChange(
  ctx: TownServerContext,
  input: {
    endpointId: string;
    baseUrl: string;
    secretAlias: string;
    reason: 'ENDPOINT_CREATED' | 'ENDPOINT_UPDATED' | 'ENDPOINT_REMOVED' | 'SECRET_ROTATED';
  },
): Promise<unknown> {
  const model = await ctx.pool.query<{ config_version: string | number }>(
    `SELECT config_version FROM api_endpoints WHERE endpoint_id = $1`,
    [input.endpointId],
  );
  return trySyncEndpointCascade(
    {
      pool: ctx.pool,
      nexus: ctx.nexus,
      eventQueue: ctx.eventQueue,
      wsHub: ctx.wsHub,
      probeModel: async (modelId: string) => {
        const probe = await ctx.modelRouter.probeModel(modelId, 8_000);
        return { ok: probe.ok, detail: probe.ok ? 'probe-ok' : (probe.error ?? 'probe-failed') };
      },
    },
    {
      ...input,
      configVersion: Number(model.rows[0]?.config_version ?? 1),
    },
  );
}

export function registerModelsVaultRoutes(
  app: FastifyInstance,
  ctx: TownServerContext,
): void {
  // Endpoints
  app.get('/api/endpoints', async () => {
    const endpoints = await ctx.modelRouter.listEndpoints(false);
    return { endpoints };
  });

  app.post('/api/endpoints', async (request, reply) => {
    const parsed = CreateEndpointSchema.safeParse(request.body);
    if (!parsed.success) {
      return reply.code(400).send({ error: 'INVALID_INPUT', issues: parsed.error.issues });
    }
    try {
      const endpoint = await ctx.modelRouter.createEndpoint(parsed.data);
      await cascadeEndpointChange(ctx, {
        endpointId: endpoint.endpoint_id,
        baseUrl: endpoint.base_url,
        secretAlias: endpoint.api_key_vault_ref,
        reason: 'ENDPOINT_CREATED',
      });
      return reply.code(201).send({ endpoint });
    } catch (err) {
      if (isUniqueViolation(err)) {
        return reply.code(409).send({
          error: 'ENDPOINT_EXISTS',
          message: `Endpoint ${parsed.data.endpoint_id} already exists`,
        });
      }
      // A missing vault secret is caller error, not a server fault.
      if ((err as { code?: string }).code === '23503') {
        return reply.code(400).send({
          error: 'SECRET_NOT_FOUND',
          message: `Store secret ${parsed.data.api_key_vault_ref} first`,
        });
      }
      throw err;
    }
  });

  app.patch('/api/endpoints/:id', async (request, reply) => {
    const { id } = request.params as { id: string };
    const parsed = UpdateEndpointSchema.safeParse(request.body);
    if (!parsed.success) {
      return reply.code(400).send({ error: 'INVALID_INPUT', issues: parsed.error.issues });
    }
    const endpoint = await ctx.modelRouter.updateEndpoint(id, parsed.data);
    if (!endpoint) {
      return reply.code(404).send({ error: 'NOT_FOUND', message: `Endpoint ${id} not found` });
    }
    // Chain #1: the graph re-points and every rider is verified again.
    const cascade = await cascadeEndpointChange(ctx, {
      endpointId: endpoint.endpoint_id,
      baseUrl: endpoint.base_url,
      secretAlias: endpoint.api_key_vault_ref,
      reason: 'ENDPOINT_UPDATED',
    });
    return { endpoint, cascade };
  });

  app.delete('/api/endpoints/:id', async (request, reply) => {
    const { id } = request.params as { id: string };
    const deleted = await ctx.modelRouter.deleteEndpoint(id);
    if (!deleted) {
      return reply.code(404).send({ error: 'NOT_FOUND', message: `Endpoint ${id} not found` });
    }
    return { ok: true, endpointId: id };
  });

  app.post('/api/endpoints/:id/fetch-models', async (request, reply) => {
    const { id } = request.params as { id: string };
    try {
      const found = await ctx.modelRouter.fetchUpstreamModels(id);
      // `models` keeps the full records (the API test and the wizard both read
      // `models[].id`); `modelIds` is the same list flattened for callers that
      // only need ids. Declaring `string[]` on the client while the server sent
      // objects was the mismatch — both shapes are now explicit.
      return {
        ok: true,
        endpointId: id,
        models: found,
        modelIds: found.map((m) => m.id),
      };
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Failed to fetch upstream models';
      return reply.code(502).send({ error: 'UPSTREAM_FETCH_FAILED', message: ctx.scrubber.scrub(msg) });
    }
  });

  /*
   * Imports several models from one endpoint in one call.
   *
   * The wizard lets the owner tick a dozen models after a fetch; without this,
   * each tick is a separate POST /api/models and a failure halfway leaves no
   * summary of what landed. Every item is reported, so a duplicate is a line in
   * the result rather than a silent skip.
   */
  app.post('/api/models/batch', async (request, reply) => {
    const parsed = z
      .object({
        endpointId: z.string().min(1).max(64),
        models: z
          .array(
            z.object({
              modelName: z.string().min(1).max(128),
              displayName: z.string().min(1).max(128).optional(),
              contextLimit: z.number().int().positive().optional(),
            }),
          )
          .min(1)
          .max(64),
      })
      .safeParse(request.body);
    if (!parsed.success) {
      return reply.code(400).send({ error: 'INVALID_INPUT', issues: parsed.error.issues });
    }

    // Refuse up front rather than letting every item fail on the foreign key:
    // the caller needs one clear reason, not N copies of a Postgres message.
    const endpointExists = await ctx.pool
      .query('SELECT 1 FROM api_endpoints WHERE endpoint_id = $1', [parsed.data.endpointId])
      .then((res) => (res.rowCount ?? 0) > 0)
      .catch(() => false);
    if (!endpointExists) {
      return reply.code(404).send({
        error: 'ENDPOINT_NOT_FOUND',
        message: `Endpoint ${parsed.data.endpointId} does not exist`,
      });
    }

    const results: Array<{ modelName: string; modelId?: string; ok: boolean; error?: string }> = [];
    for (const item of parsed.data.models) {
      // The id must be unique per endpoint and stable across imports; deriving it
      // from the endpoint and upstream name is what the wizard can promise without
      // asking the owner to invent one id per model.
      const modelId = `${parsed.data.endpointId}--${item.modelName}`
        .replace(/[^A-Za-z0-9._:-]/g, '-')
        .slice(0, 96);
      try {
        const model = await ctx.modelRouter.createModel({
          model_id: modelId,
          endpoint_id: parsed.data.endpointId,
          model_name: item.modelName,
          ...(item.contextLimit ? { physical_context_limit: item.contextLimit } : {}),
        });
        await registerModelNode(
          { pool: ctx.pool, nexus: ctx.nexus },
          { endpointId: model.endpoint_id, modelId: model.model_id },
        ).catch(() => undefined);
        results.push({ modelName: item.modelName, modelId: model.model_id, ok: true });
      } catch (err) {
        results.push({
          modelName: item.modelName,
          modelId,
          ok: false,
          error: isUniqueViolation(err)
            ? 'MODEL_EXISTS'
            : ctx.scrubber.scrub(err instanceof Error ? err.message : 'create failed').slice(0, 200),
        });
      }
    }

    const created = results.filter((r) => r.ok).length;
    return reply
      .code(created > 0 ? 201 : 409)
      .send({
        endpointId: parsed.data.endpointId,
        created,
        failed: results.length - created,
        results,
      });
  });

  /*
   * Clone a channel (spec §5.2, item 2 of the five).
   *
   * The router has had `cloneEndpoint` all along with no route on top of it, so
   * adding a second account at the same vendor meant retyping the base URL, the
   * protocol and every concurrency knob. The clone copies the parent's settings
   * and shares its vault reference, so rotating the key in one place covers both.
   */
  app.post('/api/endpoints/:id/clone', async (request, reply) => {
    const { id } = request.params as { id: string };
    const parsed = z
      .object({
        endpointId: z.string().min(1).max(64),
        displayName: z.string().min(1).max(128),
      })
      .safeParse(request.body);
    if (!parsed.success) {
      return reply.code(400).send({ error: 'INVALID_INPUT', issues: parsed.error.issues });
    }

    try {
      const endpoint = await ctx.modelRouter.cloneEndpoint(
        id,
        parsed.data.endpointId,
        parsed.data.displayName,
      );
      return reply.code(201).send({ endpoint });
    } catch (err) {
      if (isUniqueViolation(err)) {
        return reply.code(409).send({
          error: 'ENDPOINT_EXISTS',
          message: `Endpoint ${parsed.data.endpointId} already exists`,
        });
      }
      const message = err instanceof Error ? err.message : 'clone failed';
      return reply.code(404).send({ error: 'CLONE_REJECTED', message: ctx.scrubber.scrub(message) });
    }
  });

  app.post('/api/endpoints/:id/unban', async (request) => {
    const { id } = request.params as { id: string };
    await ctx.modelRouter.clearEndpointCooldown(id);
    return { ok: true, endpointId: id };
  });

  /*
   * Clone a model onto another channel (spec §5.2, item 2 of the five).
   *
   * Same model, different account: the thinking profile, tool-calling support and
   * context window carry over because they describe the model, not the account
   * serving it. Only the id and the parent endpoint change.
   */
  app.post('/api/models/:id/clone', async (request, reply) => {
    const { id } = request.params as { id: string };
    const parsed = z
      .object({
        targetEndpointId: z.string().min(1).max(64),
        modelId: z.string().min(1).max(96),
      })
      .safeParse(request.body);
    if (!parsed.success) {
      return reply.code(400).send({ error: 'INVALID_INPUT', issues: parsed.error.issues });
    }

    const source = await ctx.modelRouter.getModel(id);
    if (!source) {
      return reply.code(404).send({ error: 'NOT_FOUND', message: `Model ${id} not found` });
    }

    try {
      const model = await ctx.modelRouter.createModel({
        model_id: parsed.data.modelId,
        endpoint_id: parsed.data.targetEndpointId,
        model_name: source.model_name,
        model_kind: source.model_kind,
        embedding_dim: source.embedding_dim,
        routing_tags: [...source.routing_tags],
        priority_weight: source.priority_weight,
        thinking_capability: source.thinking_capability,
        supported_thinking_gears: [...source.supported_thinking_gears],
        preserve_reasoning_field: source.preserve_reasoning_field,
        supports_tool_calling: source.supports_tool_calling,
        physical_context_limit: source.physical_context_limit,
      });

      // Chain #1 applies to a clone as much as to a freshly created model.
      await registerModelNode(
        { pool: ctx.pool, nexus: ctx.nexus },
        { endpointId: model.endpoint_id, modelId: model.model_id },
      ).catch(() => undefined);

      return reply.code(201).send({ model });
    } catch (err) {
      if (isUniqueViolation(err)) {
        return reply.code(409).send({
          error: 'MODEL_EXISTS',
          message: `Model ${parsed.data.modelId} already exists`,
        });
      }
      throw err;
    }
  });

  // Models
  app.get('/api/models', async (request) => {
    const q = request.query as {
      endpointId?: string;
      modelKind?: 'CHAT' | 'EMBEDDING';
      routingTag?: string;
      onlyEnabled?: string;
    };
    const models = await ctx.modelRouter.listModels({
      endpointId: q.endpointId,
      modelKind: q.modelKind,
      routingTag: q.routingTag,
      onlyEnabled: q.onlyEnabled === 'true',
    });
    return { models };
  });

  app.post('/api/models', async (request, reply) => {
    const parsed = CreateModelSchema.safeParse(request.body);
    if (!parsed.success) {
      return reply.code(400).send({ error: 'INVALID_INPUT', issues: parsed.error.issues });
    }
    try {
      const model = await ctx.modelRouter.createModel(parsed.data);
      // Chain #1: a new model joins the graph immediately, so blast-radius and
      // verification already know about it before any endpoint change happens.
      await registerModelNode(
        { pool: ctx.pool, nexus: ctx.nexus },
        { endpointId: model.endpoint_id, modelId: model.model_id },
      ).catch(() => undefined);
      // A new EMBEDDING model can change the active width.
      await reindexQuietly(ctx);
      return reply.code(201).send({ model });
    } catch (err) {
      if (isUniqueViolation(err)) {
        return reply.code(409).send({
          error: 'MODEL_EXISTS',
          message: `Model ${parsed.data.model_name} already exists on endpoint ${parsed.data.endpoint_id}`,
        });
      }
      throw err;
    }
  });

  app.patch('/api/models/:id', async (request, reply) => {
    const { id } = request.params as { id: string };
    const parsed = UpdateModelSchema.safeParse(request.body);
    if (!parsed.success) {
      return reply.code(400).send({ error: 'INVALID_INPUT', issues: parsed.error.issues });
    }
    // Chain #4: turning a model off strands every agent pinned to it, so the
    // bindings are cleared first and the fallback is announced.
    const fallback =
      parsed.data.enabled === false
        ? await clearModelBindings(ctx.pool, ctx.wsHub, id, 'MODEL_DISABLED')
        : null;

    const model = await ctx.modelRouter.updateModel(id, parsed.data);
    if (!model) {
      return reply.code(404).send({ error: 'NOT_FOUND', message: `Model ${id} not found` });
    }
    // Enabling/disabling or changing the declared dimension moves the active
    // width, so the index and the vectors follow in the same request.
    await reindexQuietly(ctx);
    return fallback ? { model, fallback } : { model };
  });

  app.delete('/api/models/:id', async (request, reply) => {
    const { id } = request.params as { id: string };
    // Chain #4: clear the bindings while the rows still name this model, so the
    // alert can list who was affected and where they fall back to.
    const fallback = await clearModelBindings(ctx.pool, ctx.wsHub, id, 'MODEL_DELETED');
    const deleted = await ctx.modelRouter.deleteModel(id);
    if (!deleted) {
      return reply.code(404).send({ error: 'NOT_FOUND', message: `Model ${id} not found` });
    }
    // Deleting the active EMBEDDING model leaves no model at the old width; the
    // index is rebuilt for whatever is left (or reported as having none).
    await reindexQuietly(ctx);
    return { ok: true, modelId: id, fallback };
  });

  app.post('/api/models/:id/probe', async (request, reply) => {
    const { id } = request.params as { id: string };
    try {
      const result = await ctx.modelRouter.probeModel(id);
      return result;
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Probe failed';
      return reply.code(502).send({ error: 'PROBE_FAILED', message: ctx.scrubber.scrub(msg) });
    }
  });

  app.post('/api/models/:id/test-chat', async (request, reply) => {
    const { id } = request.params as { id: string };
    const body = (request.body ?? {}) as {
      prompt?: string;
      content?: string;
      message?: string;
      thinkingGear?: 'off' | 'low' | 'medium' | 'high' | 'max';
      maxTokens?: number;
    };
    try {
      const prompt =
        (typeof body.prompt === 'string' && body.prompt.trim()) ||
        (typeof body.content === 'string' && body.content.trim()) ||
        (typeof body.message === 'string' && body.message.trim()) ||
        'Ping. Reply briefly.';
      const res = await ctx.modelRouter.chatCompletion({
        modelId: id,
        messages: [{ role: 'user', content: prompt }],
        thinkingGear: body.thinkingGear,
        maxTokens: body.maxTokens ?? 128,
        quotaContext: { isSystemOverhead: true, zoneId: 'zone.vault' },
      });
      return {
        ...res,
        message: {
          ...res.message,
          content: res.message.content ? ctx.scrubber.scrub(res.message.content) : null,
        },
      };
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Test chat failed';
      return reply.code(502).send({ error: 'TEST_CHAT_FAILED', message: ctx.scrubber.scrub(msg) });
    }
  });

  // Quota ledgers
  app.get('/api/quota/ledgers', async (request) => {
    const q = request.query as { date?: string };
    const ownerTz = await ctx.configStore.getValue('global.owner_timezone').catch(() => 'Asia/Shanghai');

    // Fund the reserve before reading: the board is where an owner decides
    // whether to release a zone from ORANGE_SOFT_STOP, and an unfunded pool
    // would show as a line that can never be drawn on (spec §5.3).
    await ctx.quotaLedger
      .ensureReservePool({ ownerTimezone: ownerTz })
      .catch(() => undefined);

    const ledgerDate = q.date ?? getOwnerDateString(ownerTz);
    const res = await ctx.pool.query(
      `SELECT * FROM quota_ledgers WHERE ledger_date = $1 ORDER BY scope_type, scope_id`,
      [ledgerDate],
    );
    return {
      ledgerDate,
      burst5MinUsage: ctx.quotaLedger.burstBreaker.getWindowUsage(),
      burstTripped: ctx.quotaLedger.burstBreaker.isTripped(),
      ledgers: res.rows,
    };
  });

  const resumeQuotaSuspended = async (scopeType: QuotaScopeType, scopeId: string): Promise<number> => {
    const filterSql =
      scopeType === 'ZONE'
        ? `target_zone_id = $1 AND status = 'SUSPENDED_QUOTA'`
        : `status = 'SUSPENDED_QUOTA'`;
    const params = scopeType === 'ZONE' ? [scopeId] : [];
    const tasksRes = await ctx.pool.query<{ task_id: string; assigned_agent_id: string | null }>(
      `UPDATE tasks SET status = 'QUEUED', priority = 100
       WHERE ${filterSql}
       RETURNING task_id, assigned_agent_id`,
      params,
    );
    for (const row of tasksRes.rows) {
      if (row.assigned_agent_id) {
        await ctx.pool.query(
          `UPDATE agents
           SET lifecycle_state = 'DISPATCHED', wait_priority = 100, queued_since = NOW()
           WHERE agent_id = $1 AND lifecycle_state = 'SUSPENDED_QUOTA'`,
          [row.assigned_agent_id],
        );
        await ctx.eventQueue.enqueueEvent(ctx.pool, {
          eventType: 'QUOTA_RESTORED',
          targetAgentId: row.assigned_agent_id,
          urgent: true,
          priority: 100,
          payload: { taskId: row.task_id, scopeType, scopeId },
        });
      }
    }
    // A manual topup/reset is the other moment an agent parked on a task that no
    // longer exists should become usable again; otherwise it stays stuck until
    // the next day boundary.
    await releaseStaleQuotaSuspendedAgents(ctx.pool).catch(() => 0);
    return tasksRes.rowCount ?? 0;
  };

  app.post('/api/quota/topup', async (request, reply) => {
    const parsed = QuotaTopupSchema.safeParse(request.body);
    if (!parsed.success) {
      return reply.code(400).send({ error: 'INVALID_INPUT', issues: parsed.error.issues });
    }
    const result = await ctx.quotaLedger.topupAndTriggerResume({
      scopeType: parsed.data.scopeType,
      scopeId: parsed.data.scopeId,
      topupTokens: parsed.data.topupTokens ?? 500_000,
      virtualLimitTokens: parsed.data.virtualLimitTokens,
      onResume: async ({ scopeType, scopeId }) => resumeQuotaSuspended(scopeType, scopeId),
    });
    return { ok: true, ...result };
  });

  app.post('/api/quota/reset', async (request, reply) => {
    const parsed = QuotaResetSchema.safeParse(request.body);
    if (!parsed.success) {
      return reply.code(400).send({ error: 'INVALID_INPUT', issues: parsed.error.issues });
    }
    const result = await ctx.quotaLedger.topupAndTriggerResume({
      scopeType: parsed.data.scopeType,
      scopeId: parsed.data.scopeId,
      resetConsumed: true,
      onResume: async ({ scopeType, scopeId }) => resumeQuotaSuspended(scopeType, scopeId),
    });
    return { ok: true, ...result };
  });

  // Vault Secrets (strict zero plaintext exposure)
  app.get('/api/vault/secrets', async () => {
    const res = await ctx.pool.query<{
      secret_alias: string;
      display_name: string;
      secret_category: string;
      allowed_zone_ids: string[];
      rotated_at: Date;
      created_at: Date;
    }>(
      `SELECT secret_alias, display_name, secret_category, allowed_zone_ids, rotated_at, created_at
       FROM vault_secret_metadata
       ORDER BY created_at DESC`,
    );

    const secrets = res.rows.map((row) => ({
      secretAlias: row.secret_alias,
      displayName: row.display_name,
      secretCategory: row.secret_category,
      allowedZoneIds: row.allowed_zone_ids ?? [],
      configuredInVault: ctx.vaultCipher.hasSecret(row.secret_alias),
      rotatedAt: row.rotated_at,
      createdAt: row.created_at,
    }));

    return { secrets };
  });

  const handleUpsertSecret = async (
    body: unknown,
    reply: FastifyReply,
  ) => {
    const parsed = UpsertVaultSecretSchema.safeParse(body);
    if (!parsed.success) {
      return reply.code(400).send({ error: 'INVALID_INPUT', issues: parsed.error.issues });
    }
    const allowed = parsed.data.allowedZoneIds.length > 0 ? parsed.data.allowedZoneIds : ['zone.vault'];
    ctx.scrubber.registerSecret(parsed.data.plaintextValue);
    await ctx.vaultSecrets.upsertSecret({
      secretAlias: parsed.data.secretAlias,
      displayName: parsed.data.displayName,
      secretCategory: parsed.data.secretCategory,
      allowedZoneIds: allowed,
      plaintextValue: parsed.data.plaintextValue,
    });

    // Chain #1: a rotated secret re-points every endpoint that reads it, and each
    // one is verified live afterwards instead of failing on the next real call.
    const rotated = await ctx.pool.query<{ endpoint_id: string; base_url: string }>(
      `SELECT endpoint_id, base_url FROM api_endpoints
        WHERE api_key_vault_ref = $1 ORDER BY endpoint_id ASC`,
      [parsed.data.secretAlias],
    );
    const cascades = [];
    for (const row of rotated.rows) {
      cascades.push(
        await cascadeEndpointChange(ctx, {
          endpointId: row.endpoint_id,
          baseUrl: row.base_url,
          secretAlias: parsed.data.secretAlias,
          reason: 'SECRET_ROTATED',
        }),
      );
    }

    return reply.code(201).send({
      ok: true,
      secret: {
        secretAlias: parsed.data.secretAlias,
        displayName: parsed.data.displayName,
        secretCategory: parsed.data.secretCategory,
        allowedZoneIds: allowed,
        configuredInVault: true,
      },
    });
  };

  app.post('/api/vault/secrets', async (request, reply) => handleUpsertSecret(request.body, reply));
  app.put('/api/vault/secrets', async (request, reply) => handleUpsertSecret(request.body, reply));

  app.put('/api/vault/secrets/:alias/zones', async (request, reply) => {
    const { alias } = request.params as { alias: string };
    const parsed = z.object({ allowedZoneIds: z.array(z.string()) }).safeParse(request.body);
    if (!parsed.success) {
      return reply.code(400).send({ error: 'INVALID_INPUT', issues: parsed.error.issues });
    }
    await ctx.vaultSecrets.updateAllowedZones(alias, parsed.data.allowedZoneIds);
    return { ok: true, secretAlias: alias, allowedZoneIds: parsed.data.allowedZoneIds };
  });

  app.delete('/api/vault/secrets/:alias', async (request, reply) => {
    const { alias } = request.params as { alias: string };
    const delRes = await ctx.pool.query(
      `DELETE FROM vault_secret_metadata WHERE secret_alias = $1`,
      [alias],
    );
    ctx.vaultCipher.deleteSecret(alias);
    if ((delRes.rowCount ?? 0) === 0) {
      return reply.code(404).send({ error: 'NOT_FOUND', message: `Secret ${alias} not found` });
    }
    return { ok: true, secretAlias: alias };
  });
}
