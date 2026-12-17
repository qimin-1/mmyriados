/**
 * Model prices (D79), spend mandates (D89), per-request accounting (D40), and
 * idempotent budget entries (D41) — closes F09, T06, T07, T56.
 *
 * Uses integer nano-units (`SCALE = 100_000_000`) for currency math and `NUMERIC(24,8)`
 * in PostgreSQL so binary floating-point rounding never leaks into cost accounting.
 */
import crypto from 'node:crypto';
import { withTransaction } from '@ai-town/kernel-core';
import type { Pool } from 'pg';

const SCALE = 100_000_000;

export function toNanoUnits(amount: string | number): bigint {
  const num = typeof amount === 'number' ? amount : Number(amount);
  if (!Number.isFinite(num) || num < 0) return 0n;
  return BigInt(Math.round(num * SCALE));
}

export function fromNanoUnits(nano: bigint): string {
  const whole = nano / BigInt(SCALE);
  const frac = (nano % BigInt(SCALE)).toString().padStart(8, '0');
  return `${whole.toString()}.${frac}`;
}

export class FinanceError extends Error {
  constructor(
    public readonly code: string,
    message: string,
    public readonly status: number,
    public readonly detail?: unknown,
  ) {
    super(message);
    this.name = 'FinanceError';
  }
}

export interface ModelPriceRow {
  readonly price_rev: string;
  readonly model_id: string;
  readonly currency: string;
  readonly units: string | number;
  readonly input: string;
  readonly output: string;
  readonly cached: string | null;
  readonly starts_at: Date;
  readonly ends_at: Date | null;
}

export interface SpendMandateRow {
  readonly mandate_id: string;
  readonly owner_id: string | null;
  readonly channel_scope: Record<string, unknown>;
  readonly purposes: string[];
  readonly currency: string;
  readonly per_call: string;
  readonly per_day: string;
  readonly mode: 'ONCE' | 'STANDING';
  readonly valid_from: Date;
  readonly valid_to: Date;
  readonly approved_ref: string;
  readonly state: 'ACTIVE' | 'PAUSED' | 'REVOKED' | 'EXPIRED';
  readonly revision: string | number;
  readonly created_at: Date;
  readonly updated_at: Date;
}

export interface ModelRequestRow {
  readonly request_id: string;
  readonly logical_call_id: string;
  readonly attempt: number;
  readonly model_id: string;
  readonly endpoint_id: string;
  readonly agent_id: string | null;
  readonly zone_id: string | null;
  readonly task_id: string | null;
  readonly campaign_id: string | null;
  readonly category: string;
  readonly price_rev: string | null;
  readonly ledger_date: string;
  readonly usage: Record<string, unknown>;
  readonly reserved: string | number;
  readonly actual: string | number | null;
  readonly cost: string | null;
  readonly currency: string | null;
  readonly state: 'RESERVED' | 'SENT' | 'ESTIMATED' | 'SETTLED' | 'VOID';
  readonly estimate: boolean;
  readonly started_at: Date;
  readonly finished_at: Date | null;
  readonly mandate_id: string | null;
  readonly cost_hold: string | null;
  readonly purpose: string;
}

export async function setModelPrice(
  pool: Pool,
  input: {
    readonly modelId: string;
    readonly currency: string;
    readonly units?: number;
    readonly inputPrice: string | number;
    readonly outputPrice: string | number;
    readonly cachedPrice?: string | number | null;
  },
): Promise<ModelPriceRow> {
  const inNano = toNanoUnits(input.inputPrice);
  const outNano = toNanoUnits(input.outputPrice);
  const cachedNano = input.cachedPrice != null ? toNanoUnits(input.cachedPrice) : null;
  return withTransaction(pool, async (client) => {
    await client.query(
      `UPDATE model_prices SET ends_at = NOW()
        WHERE model_id = $1 AND currency = $2 AND ends_at IS NULL`,
      [input.modelId, input.currency],
    );
    const ins = await client.query<ModelPriceRow>(
      `INSERT INTO model_prices (model_id, currency, units, input, output, cached)
       VALUES ($1, $2, $3, $4::numeric, $5::numeric, $6::numeric)
       RETURNING *`,
      [
        input.modelId,
        input.currency,
        Math.max(1, input.units ?? 1_000_000),
        fromNanoUnits(inNano),
        fromNanoUnits(outNano),
        cachedNano !== null ? fromNanoUnits(cachedNano) : null,
      ],
    );
    return ins.rows[0]!;
  });
}

export async function getActiveModelPrice(pool: Pool, modelId: string): Promise<ModelPriceRow | null> {
  const res = await pool.query<ModelPriceRow>(
    `SELECT * FROM model_prices
      WHERE model_id = $1 AND starts_at <= NOW() AND (ends_at IS NULL OR ends_at > NOW())
      ORDER BY starts_at DESC LIMIT 1`,
    [modelId],
  );
  return res.rows[0] ?? null;
}

export async function createSpendMandate(
  pool: Pool,
  input: {
    readonly ownerId?: string | null;
    readonly channelScope: Record<string, unknown>;
    readonly purposes: string[];
    readonly currency: string;
    readonly perCall: string | number;
    readonly perDay: string | number;
    readonly mode: 'ONCE' | 'STANDING';
    readonly validFrom?: Date;
    readonly validTo: Date;
    readonly approvedRef: string;
  },
): Promise<SpendMandateRow> {
  const perCallNano = toNanoUnits(input.perCall);
  const perDayNano = toNanoUnits(input.perDay);
  if (perCallNano > perDayNano) {
    throw new FinanceError('INVALID_LIMITS', 'perCall cannot exceed perDay', 400);
  }
  if (!input.approvedRef.trim()) {
    throw new FinanceError('APPROVAL_REQUIRED', 'approvedRef is required for spend mandate', 400);
  }
  const res = await pool.query<SpendMandateRow>(
    `INSERT INTO model_spend_mandates
       (owner_id, channel_scope, purposes, currency, per_call, per_day, mode, valid_from, valid_to, approved_ref)
     VALUES ($1, $2::jsonb, $3::text[], $4, $5::numeric, $6::numeric, $7, $8, $9, $10)
     RETURNING *`,
    [
      input.ownerId ?? null,
      JSON.stringify(input.channelScope),
      input.purposes,
      input.currency,
      fromNanoUnits(perCallNano),
      fromNanoUnits(perDayNano),
      input.mode,
      (input.validFrom ?? new Date()).toISOString(),
      input.validTo.toISOString(),
      input.approvedRef,
    ],
  );
  return res.rows[0]!;
}

export async function listSpendMandates(pool: Pool, state?: string): Promise<SpendMandateRow[]> {
  const params: unknown[] = [];
  const where = state ? ((params.push(state), `WHERE state = $1`)) : '';
  const res = await pool.query<SpendMandateRow>(
    `SELECT * FROM model_spend_mandates ${where} ORDER BY created_at DESC LIMIT 100`,
    params,
  );
  return res.rows;
}

export async function getSpendMandate(pool: Pool, mandateId: string): Promise<SpendMandateRow | null> {
  const res = await pool.query<SpendMandateRow>(
    `SELECT * FROM model_spend_mandates WHERE mandate_id = $1`,
    [mandateId],
  );
  return res.rows[0] ?? null;
}

export async function transitionSpendMandate(
  pool: Pool,
  mandateId: string,
  action: 'pause' | 'resume' | 'revoke',
  expectedRevision?: number,
): Promise<SpendMandateRow> {
  return withTransaction(pool, async (client) => {
    const locked = await client.query<SpendMandateRow>(
      `SELECT * FROM model_spend_mandates WHERE mandate_id = $1 FOR UPDATE`,
      [mandateId],
    );
    const cur = locked.rows[0];
    if (!cur) throw new FinanceError('MANDATE_NOT_FOUND', 'spend mandate not found', 404);
    if (expectedRevision !== undefined && Number(cur.revision) !== expectedRevision) {
      throw new FinanceError('VERSION_CONFLICT', 'mandate revision mismatch', 409, {
        currentRevision: Number(cur.revision),
      });
    }
    if (cur.state === 'REVOKED' || cur.state === 'EXPIRED') {
      throw new FinanceError('MANDATE_TERMINAL', `cannot ${action} mandate in ${cur.state}`, 409);
    }
    const nextState = action === 'pause' ? 'PAUSED' : action === 'resume' ? 'ACTIVE' : 'REVOKED';
    const upd = await client.query<SpendMandateRow>(
      `UPDATE model_spend_mandates
          SET state = $2, revision = revision + 1, updated_at = NOW()
        WHERE mandate_id = $1
        RETURNING *`,
      [mandateId, nextState],
    );
    return upd.rows[0]!;
  });
}

export async function reviseSpendMandate(
  pool: Pool,
  mandateId: string,
  input: {
    readonly purposes?: string[];
    readonly perCall?: string | number;
    readonly perDay?: string | number;
    readonly validTo?: Date;
    readonly expectedRevision?: number;
  },
): Promise<SpendMandateRow> {
  return withTransaction(pool, async (client) => {
    const locked = await client.query<SpendMandateRow>(
      `SELECT * FROM model_spend_mandates WHERE mandate_id = $1 FOR UPDATE`,
      [mandateId],
    );
    const cur = locked.rows[0];
    if (!cur) throw new FinanceError('MANDATE_NOT_FOUND', 'spend mandate not found', 404);
    if (input.expectedRevision !== undefined && Number(cur.revision) !== input.expectedRevision) {
      throw new FinanceError('VERSION_CONFLICT', 'mandate revision mismatch', 409, {
        currentRevision: Number(cur.revision),
      });
    }
    if (cur.state === 'REVOKED') throw new FinanceError('MANDATE_REVOKED', 'revoked mandate cannot be revised', 409);
    const nextPerCall = input.perCall !== undefined ? toNanoUnits(input.perCall) : toNanoUnits(cur.per_call);
    const nextPerDay = input.perDay !== undefined ? toNanoUnits(input.perDay) : toNanoUnits(cur.per_day);
    if (nextPerCall > nextPerDay) {
      throw new FinanceError('INVALID_LIMITS', 'perCall cannot exceed perDay', 400);
    }
    const upd = await client.query<SpendMandateRow>(
      `UPDATE model_spend_mandates
          SET purposes = COALESCE($2::text[], purposes),
              per_call = $3::numeric,
              per_day = $4::numeric,
              valid_to = COALESCE($5::timestamptz, valid_to),
              revision = revision + 1,
              updated_at = NOW()
        WHERE mandate_id = $1
        RETURNING *`,
      [
        mandateId,
        input.purposes ?? null,
        fromNanoUnits(nextPerCall),
        fromNanoUnits(nextPerDay),
        input.validTo ? input.validTo.toISOString() : null,
      ],
    );
    return upd.rows[0]!;
  });
}

export async function getMandateUsage(
  pool: Pool,
  mandateId: string,
): Promise<{ mandate: SpendMandateRow; usedToday: string; heldToday: string; requestCount: number }> {
  const mandate = await getSpendMandate(pool, mandateId);
  if (!mandate) throw new FinanceError('MANDATE_NOT_FOUND', 'spend mandate not found', 404);
  const res = await pool.query<{ used: string; held: string; cnt: string }>(
    `SELECT COALESCE(SUM(cost) FILTER (WHERE state = 'SETTLED'), 0)::text AS used,
            COALESCE(SUM(cost_hold) FILTER (WHERE state IN ('RESERVED', 'SENT', 'ESTIMATED')), 0)::text AS held,
            COUNT(*)::text AS cnt
       FROM model_requests
      WHERE mandate_id = $1 AND ledger_date = (NOW() AT TIME ZONE 'UTC')::date`,
    [mandateId],
  );
  return {
    mandate,
    usedToday: res.rows[0]?.used ?? '0.00000000',
    heldToday: res.rows[0]?.held ?? '0.00000000',
    requestCount: Number(res.rows[0]?.cnt ?? 0),
  };
}

export async function reserveModelRequest(
  pool: Pool,
  input: {
    readonly logicalCallId?: string;
    readonly attempt?: number;
    readonly modelId: string;
    readonly endpointId: string;
    readonly agentId?: string | null;
    readonly zoneId?: string | null;
    readonly taskId?: string | null;
    readonly campaignId?: string | null;
    readonly category?: string;
    readonly purpose?: string;
    readonly reservedTokens: number;
    readonly mandateId?: string | null;
    readonly ledgerDate?: string;
  },
): Promise<ModelRequestRow> {
  const logicalCallId = input.logicalCallId ?? crypto.randomUUID();
  const attempt = input.attempt ?? 1;
  const ledgerDate = input.ledgerDate ?? new Date().toISOString().slice(0, 10);
  const purpose = input.purpose ?? 'WORK';

  return withTransaction(pool, async (client) => {
    const priceRes = await client.query<ModelPriceRow>(
      `SELECT * FROM model_prices
        WHERE model_id = $1 AND starts_at <= NOW() AND (ends_at IS NULL OR ends_at > NOW())
        ORDER BY starts_at DESC LIMIT 1`,
      [input.modelId],
    );
    const price = priceRes.rows[0] ?? null;
    let costHoldNano = 0n;
    if (price) {
      const units = BigInt(Math.max(1, Number(price.units)));
      const outPriceNano = toNanoUnits(price.output);
      costHoldNano = (BigInt(Math.max(0, input.reservedTokens)) * outPriceNano) / units;
    }

    let mandateRev: number | null = null;
    if (input.mandateId) {
      const mRes = await client.query<SpendMandateRow>(
        `SELECT * FROM model_spend_mandates WHERE mandate_id = $1 FOR UPDATE`,
        [input.mandateId],
      );
      const mandate = mRes.rows[0];
      if (!mandate) throw new FinanceError('MANDATE_NOT_FOUND', 'spend mandate not found', 404);
      if (mandate.state !== 'ACTIVE') {
        throw new FinanceError('MANDATE_INACTIVE', `mandate is ${mandate.state}`, 403);
      }
      const now = new Date();
      if (now < new Date(mandate.valid_from) || now > new Date(mandate.valid_to)) {
        throw new FinanceError('MANDATE_EXPIRED', 'mandate outside valid time window', 403);
      }
      if (mandate.purposes.length > 0 && !mandate.purposes.includes(purpose)) {
        throw new FinanceError('MANDATE_PURPOSE_DENIED', `purpose ${purpose} not allowed by mandate`, 403);
      }
      if (!price) {
        throw new FinanceError('UNKNOWN_MODEL_PRICE', `no active price registered for ${input.modelId}`, 409);
      }
      if (costHoldNano > toNanoUnits(mandate.per_call)) {
        throw new FinanceError('MANDATE_PER_CALL_EXCEEDED', 'estimated cost exceeds per_call limit', 403);
      }
      const usedRes = await client.query<{ total: string }>(
        `SELECT COALESCE(SUM(COALESCE(cost, cost_hold, 0)), 0)::text AS total
           FROM model_requests
          WHERE mandate_id = $1 AND ledger_date = $2::date AND state <> 'VOID'`,
        [mandate.mandate_id, ledgerDate],
      );
      const dayTotalNano = toNanoUnits(usedRes.rows[0]?.total ?? '0') + costHoldNano;
      if (dayTotalNano > toNanoUnits(mandate.per_day)) {
        throw new FinanceError('MANDATE_DAILY_LIMIT_EXCEEDED', 'estimated cost exceeds per_day limit', 403);
      }
      mandateRev = Number(mandate.revision);
      if (mandate.mode === 'ONCE') {
        await client.query(
          `UPDATE model_spend_mandates SET state = 'EXPIRED', revision = revision + 1, updated_at = NOW() WHERE mandate_id = $1`,
          [mandate.mandate_id],
        );
      }
    }

    const ins = await client.query<ModelRequestRow>(
      `INSERT INTO model_requests
         (logical_call_id, attempt, model_id, endpoint_id, agent_id, zone_id, task_id, campaign_id,
          category, price_rev, ledger_date, reserved, cost_hold, currency, state, mandate_id, mandate_rev, purpose)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11::date, $12, $13::numeric, $14, 'RESERVED', $15, $16, $17)
       ON CONFLICT (logical_call_id, attempt) DO UPDATE SET model_id = model_requests.model_id
       RETURNING *`,
      [
        logicalCallId,
        attempt,
        input.modelId,
        input.endpointId,
        input.agentId ?? null,
        input.zoneId ?? null,
        input.taskId ?? null,
        input.campaignId ?? null,
        input.category ?? 'CHAT',
        price?.price_rev ?? null,
        ledgerDate,
        Math.max(0, Math.round(input.reservedTokens)),
        fromNanoUnits(costHoldNano),
        price?.currency ?? null,
        input.mandateId ?? null,
        mandateRev,
        purpose,
      ],
    );
    const reqRow = ins.rows[0]!;
    await client.query(
      `INSERT INTO budget_entries
         (entry_key, request_id, scope_type, scope_id, ledger_date, kind, amount, currency, cost_delta)
       VALUES ($1, $2, $3, $4, $5::date, 'HOLD', $6, $7, $8::numeric)
       ON CONFLICT (entry_key) DO NOTHING`,
      [
        `hold:${reqRow.request_id}`,
        reqRow.request_id,
        input.zoneId ? 'ZONE' : 'ENDPOINT',
        input.zoneId ?? input.endpointId,
        ledgerDate,
        Math.max(0, Math.round(input.reservedTokens)),
        price?.currency ?? null,
        fromNanoUnits(costHoldNano),
      ],
    );
    return reqRow;
  });
}

export async function settleModelRequest(
  pool: Pool,
  requestId: string,
  input: {
    readonly actualTokens: number;
    readonly usage?: Record<string, unknown>;
    readonly receiptKey?: string;
    readonly voided?: boolean;
  },
): Promise<ModelRequestRow> {
  return withTransaction(pool, async (client) => {
    const locked = await client.query<ModelRequestRow>(
      `SELECT * FROM model_requests WHERE request_id = $1 FOR UPDATE`,
      [requestId],
    );
    const cur = locked.rows[0];
    if (!cur) throw new FinanceError('REQUEST_NOT_FOUND', 'model request not found', 404);
    if (cur.state === 'SETTLED' || cur.state === 'VOID') {
      return cur;
    }

    const actual = Math.max(0, Math.round(input.actualTokens));
    const reserved = Number(cur.reserved);
    let costNano = 0n;
    if (!input.voided && cur.price_rev) {
      const pr = await client.query<ModelPriceRow>(`SELECT * FROM model_prices WHERE price_rev = $1`, [cur.price_rev]);
      const p = pr.rows[0];
      if (p) {
        const promptTok = BigInt(Math.max(0, Number(input.usage?.['promptTokens'] ?? 0)));
        const compTok = BigInt(Math.max(0, Number(input.usage?.['completionTokens'] ?? actual)));
        const units = BigInt(Math.max(1, Number(p.units)));
        costNano = (promptTok * toNanoUnits(p.input) + compTok * toNanoUnits(p.output)) / units;
      }
    }

    const nextState = input.voided ? 'VOID' : 'SETTLED';
    const upd = await client.query<ModelRequestRow>(
      `UPDATE model_requests
          SET actual = $2,
              usage = $3::jsonb,
              cost = $4::numeric,
              state = $5,
              estimate = FALSE,
              finished_at = NOW()
        WHERE request_id = $1
        RETURNING *`,
      [requestId, actual, JSON.stringify(input.usage ?? {}), fromNanoUnits(costNano), nextState],
    );
    const settled = upd.rows[0]!;
    const settleKey = `settle:${requestId}:${input.receiptKey ?? 'final'}`;
    const releaseAmount = Math.max(0, reserved - actual);
    if (releaseAmount > 0) {
      await client.query(
        `INSERT INTO budget_entries
           (entry_key, request_id, scope_type, scope_id, ledger_date, kind, amount, currency, cost_delta)
         VALUES ($1, $2, $3, $4, $5::date, 'RELEASE', $6, $7, 0)
         ON CONFLICT (entry_key) DO NOTHING`,
        [
          `release:${requestId}`,
          requestId,
          cur.zone_id ? 'ZONE' : 'ENDPOINT',
          cur.zone_id ?? cur.endpoint_id,
          cur.ledger_date,
          releaseAmount,
          cur.currency,
        ],
      );
    }
    if (!input.voided) {
      await client.query(
        `INSERT INTO budget_entries
           (entry_key, request_id, scope_type, scope_id, ledger_date, kind, amount, currency, cost_delta)
         VALUES ($1, $2, $3, $4, $5::date, 'DEBIT', $6, $7, $8::numeric)
         ON CONFLICT (entry_key) DO NOTHING`,
        [
          settleKey,
          requestId,
          cur.zone_id ? 'ZONE' : 'ENDPOINT',
          cur.zone_id ?? cur.endpoint_id,
          cur.ledger_date,
          actual,
          cur.currency,
          fromNanoUnits(costNano),
        ],
      );
    }
    return settled;
  });
}

export async function listModelRequests(
  pool: Pool,
  filters: { state?: string; ledgerDate?: string; limit?: number } = {},
): Promise<ModelRequestRow[]> {
  const conds: string[] = [];
  const params: unknown[] = [];
  if (filters.state) {
    params.push(filters.state);
    conds.push(`state = $${params.length}`);
  }
  if (filters.ledgerDate) {
    params.push(filters.ledgerDate);
    conds.push(`ledger_date = $${params.length}::date`);
  }
  const limit = Math.min(100, Math.max(1, Number(filters.limit ?? 50)));
  params.push(limit);
  const where = conds.length > 0 ? `WHERE ${conds.join(' AND ')}` : '';
  const res = await pool.query<ModelRequestRow>(
    `SELECT * FROM model_requests ${where} ORDER BY started_at DESC LIMIT $${params.length}`,
    params,
  );
  return res.rows;
}

export async function reconcileQuotaStatement(
  pool: Pool,
  entries: ReadonlyArray<{ requestId: string; actualTokens: number; receiptKey?: string }>,
): Promise<{ reconciled: number; skippedUnknown: number }> {
  let reconciled = 0;
  let skippedUnknown = 0;
  for (const entry of entries) {
    try {
      await settleModelRequest(pool, entry.requestId, {
        actualTokens: entry.actualTokens,
        ...(entry.receiptKey ? { receiptKey: entry.receiptKey } : {}),
      });
      reconciled += 1;
    } catch {
      skippedUnknown += 1;
    }
  }
  return { reconciled, skippedUnknown };
}
