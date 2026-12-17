/**
 * V7.2 Wave 2 finance, spend mandates, model pricing & quota reconciliation routes:
 *   /api/spend-mandates*
 *   /api/quota/{requests,forecast,import-statement,reconcile}
 *   /api/models/:id/{price,health}
 */
import type { FastifyInstance, FastifyReply } from 'fastify';
import { z } from 'zod';
import type { TownServerContext } from '../context.js';
import {
  FinanceError,
  createSpendMandate,
  getActiveModelPrice,
  getMandateUsage,
  getSpendMandate,
  listModelRequests,
  listSpendMandates,
  reconcileQuotaStatement,
  reviseSpendMandate,
  setModelPrice,
  transitionSpendMandate,
} from '../services/finance-service.js';

function handleErr(reply: FastifyReply, err: unknown): FastifyReply {
  if (err instanceof FinanceError) {
    return reply.code(err.status).send({
      error: err.code,
      message: err.message,
      ...(err.detail === undefined ? {} : { detail: err.detail }),
    });
  }
  throw err;
}

const CreateMandateSchema = z.object({
  channelScope: z.record(z.string(), z.unknown()).default({}),
  purposes: z.array(z.string().min(1)).default(['WORK']),
  currency: z.string().trim().min(1).max(8).default('USD'),
  perCall: z.union([z.string(), z.number()]),
  perDay: z.union([z.string(), z.number()]),
  mode: z.enum(['ONCE', 'STANDING']).default('STANDING'),
  validFrom: z.string().datetime().optional(),
  validTo: z.string().datetime(),
  approvedRef: z.string().trim().min(1).max(256),
});

export function registerFinanceRoutes(app: FastifyInstance, ctx: TownServerContext): void {
  // ---- Spend mandates (D89) --------------------------------------------
  app.get('/api/spend-mandates', async (request) => {
    const q = request.query as { state?: string };
    return { mandates: await listSpendMandates(ctx.pool, q.state) };
  });

  app.get('/api/spend-mandates/:id', async (request, reply) => {
    const { id } = request.params as { id: string };
    const mandate = await getSpendMandate(ctx.pool, id);
    if (!mandate) return reply.code(404).send({ error: 'MANDATE_NOT_FOUND' });
    return { mandate };
  });

  app.post('/api/spend-mandates/preview', async (request, reply) => {
    const parsed = CreateMandateSchema.partial({ approvedRef: true }).safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({ error: 'INVALID_INPUT', issues: parsed.error.issues });
    const unknownPrices = await ctx.pool.query<{ model_id: string }>(
      `SELECT m.model_id FROM api_models m
        WHERE m.enabled = TRUE
          AND NOT EXISTS (
            SELECT 1 FROM model_prices p
             WHERE p.model_id = m.model_id AND (p.ends_at IS NULL OR p.ends_at > NOW())
          )`,
    );
    return {
      currency: parsed.data.currency ?? 'USD',
      perCall: parsed.data.perCall ?? '0',
      perDay: parsed.data.perDay ?? '0',
      unknownPrices: unknownPrices.rows.map((r) => r.model_id),
      approvalRequired: true,
    };
  });

  app.post('/api/spend-mandates', async (request, reply) => {
    const parsed = CreateMandateSchema.safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({ error: 'INVALID_INPUT', issues: parsed.error.issues });
    try {
      const mandate = await createSpendMandate(ctx.pool, {
        ownerId: request.townUser?.userId ?? null,
        channelScope: parsed.data.channelScope,
        purposes: parsed.data.purposes,
        currency: parsed.data.currency,
        perCall: parsed.data.perCall,
        perDay: parsed.data.perDay,
        mode: parsed.data.mode,
        ...(parsed.data.validFrom ? { validFrom: new Date(parsed.data.validFrom) } : {}),
        validTo: new Date(parsed.data.validTo),
        approvedRef: parsed.data.approvedRef,
      });
      return reply.code(201).send({ mandate });
    } catch (err) {
      return handleErr(reply, err);
    }
  });

  for (const action of ['pause', 'resume', 'revoke'] as const) {
    app.post(`/api/spend-mandates/:id/${action}`, async (request, reply) => {
      const { id } = request.params as { id: string };
      const body = (request.body ?? {}) as { expectedRevision?: number };
      try {
        return { mandate: await transitionSpendMandate(ctx.pool, id, action, body.expectedRevision) };
      } catch (err) {
        return handleErr(reply, err);
      }
    });
  }

  app.post('/api/spend-mandates/:id/revise', async (request, reply) => {
    const { id } = request.params as { id: string };
    const parsed = z.object({
      purposes: z.array(z.string().min(1)).optional(),
      perCall: z.union([z.string(), z.number()]).optional(),
      perDay: z.union([z.string(), z.number()]).optional(),
      validTo: z.string().datetime().optional(),
      expectedRevision: z.number().int().positive().optional(),
    }).safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({ error: 'INVALID_INPUT', issues: parsed.error.issues });
    try {
      const mandate = await reviseSpendMandate(ctx.pool, id, {
        ...(parsed.data.purposes ? { purposes: parsed.data.purposes } : {}),
        ...(parsed.data.perCall !== undefined ? { perCall: parsed.data.perCall } : {}),
        ...(parsed.data.perDay !== undefined ? { perDay: parsed.data.perDay } : {}),
        ...(parsed.data.validTo ? { validTo: new Date(parsed.data.validTo) } : {}),
        ...(parsed.data.expectedRevision !== undefined ? { expectedRevision: parsed.data.expectedRevision } : {}),
      });
      return { mandate };
    } catch (err) {
      return handleErr(reply, err);
    }
  });

  app.get('/api/spend-mandates/:id/usage', async (request, reply) => {
    const { id } = request.params as { id: string };
    try {
      return await getMandateUsage(ctx.pool, id);
    } catch (err) {
      return handleErr(reply, err);
    }
  });

  // ---- Quota requests, forecast & reconciliation (D40/D41) -------------
  app.get('/api/quota/requests', async (request) => {
    const q = request.query as { state?: string; ledgerDate?: string; limit?: string };
    return {
      requests: await listModelRequests(ctx.pool, {
        ...(q.state ? { state: q.state } : {}),
        ...(q.ledgerDate ? { ledgerDate: q.ledgerDate } : {}),
        ...(q.limit ? { limit: Number(q.limit) } : {}),
      }),
    };
  });

  app.get('/api/quota/forecast', async () => {
    const res = await ctx.pool.query<{ total_reserved: string; total_cost: string; open_count: string }>(
      `SELECT COALESCE(SUM(reserved) FILTER (WHERE state IN ('RESERVED','SENT','ESTIMATED')), 0)::text AS total_reserved,
              COALESCE(SUM(cost) FILTER (WHERE state = 'SETTLED'), 0)::text AS total_cost,
              COUNT(*) FILTER (WHERE state IN ('RESERVED','SENT','ESTIMATED'))::text AS open_count
         FROM model_requests
        WHERE ledger_date = (NOW() AT TIME ZONE 'UTC')::date`,
    );
    const row = res.rows[0];
    return {
      reservedTokensToday: Number(row?.total_reserved ?? 0),
      settledCostToday: row?.total_cost ?? '0.00000000',
      openUnsettledRequests: Number(row?.open_count ?? 0),
    };
  });

  const StatementSchema = z.object({
    entries: z.array(z.object({
      requestId: z.string().uuid(),
      actualTokens: z.number().int().nonnegative(),
      receiptKey: z.string().max(128).optional(),
    })).max(500),
  });

  app.post('/api/quota/import-statement', async (request, reply) => {
    const parsed = StatementSchema.safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({ error: 'INVALID_INPUT', issues: parsed.error.issues });
    return reconcileQuotaStatement(
      ctx.pool,
      parsed.data.entries.map((e) => ({
        requestId: e.requestId,
        actualTokens: e.actualTokens,
        ...(e.receiptKey !== undefined ? { receiptKey: e.receiptKey } : {}),
      })),
    );
  });

  app.post('/api/quota/reconcile', async (request, reply) => {
    const parsed = StatementSchema.safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({ error: 'INVALID_INPUT', issues: parsed.error.issues });
    return reconcileQuotaStatement(
      ctx.pool,
      parsed.data.entries.map((e) => ({
        requestId: e.requestId,
        actualTokens: e.actualTokens,
        ...(e.receiptKey !== undefined ? { receiptKey: e.receiptKey } : {}),
      })),
    );
  });

  // ---- Model pricing & health (D79 / D07) ------------------------------
  app.post('/api/models/:id/price', async (request, reply) => {
    const { id } = request.params as { id: string };
    const parsed = z.object({
      currency: z.string().trim().min(1).max(8).default('USD'),
      units: z.number().int().positive().optional(),
      input: z.union([z.string(), z.number()]),
      output: z.union([z.string(), z.number()]),
      cached: z.union([z.string(), z.number()]).nullable().optional(),
    }).safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({ error: 'INVALID_INPUT', issues: parsed.error.issues });
    const price = await setModelPrice(ctx.pool, {
      modelId: id,
      currency: parsed.data.currency,
      ...(parsed.data.units !== undefined ? { units: parsed.data.units } : {}),
      inputPrice: parsed.data.input,
      outputPrice: parsed.data.output,
      ...(parsed.data.cached !== undefined ? { cachedPrice: parsed.data.cached } : {}),
    });
    return reply.code(201).send({ price });
  });

  app.get('/api/models/:id/health', async (request, reply) => {
    const { id } = request.params as { id: string };
    const res = await ctx.pool.query<Record<string, unknown>>(
      `SELECT m.model_id, m.model_name, m.enabled, m.thinking_capability, m.supported_thinking_gears,
              m.last_latency_ms, m.last_tokens_per_sec, m.updated_at,
              e.endpoint_id, e.cooldown_until, e.enabled AS endpoint_enabled
         FROM api_models m
         JOIN api_endpoints e ON e.endpoint_id = m.endpoint_id
        WHERE m.model_id = $1`,
      [id],
    );
    const row = res.rows[0];
    if (!row) return reply.code(404).send({ error: 'MODEL_NOT_FOUND' });
    const price = await getActiveModelPrice(ctx.pool, id);
    return {
      health: {
        ...row,
        priceRegistered: price !== null,
        activePrice: price,
      },
    };
  });
}
