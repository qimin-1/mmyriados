/**
 * Business intents (D88) & durable delivery outbox (D52) — closes F06, L50, T54, B24.
 *
 * One business effect is represented by a single `business_intents` row keyed by
 * `businessKey`. Outbound notifications write to `delivery_outbox`, and a retry is
 * strictly forbidden while delivery state is UNKNOWN (must reconcile first).
 */
import crypto from 'node:crypto';
import { withTransaction } from '@ai-town/kernel-core';
import type { Pool, PoolClient } from 'pg';

export type IntentState =
  | 'OPEN'
  | 'SELECTED'
  | 'SENT'
  | 'CONFIRMED'
  | 'PROVEN_ABSENT'
  | 'UNKNOWN'
  | 'CANCELLED';

export type DeliveryState =
  | 'PENDING'
  | 'SENT'
  | 'DELIVERED'
  | 'UNKNOWN'
  | 'FAILED'
  | 'CANCELLED';

export class DeliveryIntentError extends Error {
  constructor(
    public readonly code: string,
    message: string,
    public readonly status: number,
    public readonly detail?: unknown,
  ) {
    super(message);
    this.name = 'DeliveryIntentError';
  }
}

export interface BusinessIntentRow {
  readonly intent_id: string;
  readonly business_key: string;
  readonly purpose_ref: string;
  readonly object_ref: string;
  readonly period_key: string;
  readonly effect_kind: string;
  readonly intent_rev: string | number;
  readonly args_hash: string;
  readonly source_ref: string;
  readonly previous_id: string | null;
  readonly selected_ref: string | null;
  readonly owner_ref: string | null;
  readonly state: IntentState;
  readonly receipt_ref: string | null;
  readonly next_check: Date | null;
  readonly version: string | number;
  readonly created_at: Date;
  readonly updated_at: Date;
}

export interface DeliveryOutboxRow {
  readonly delivery_id: string;
  readonly message_key: string;
  readonly channel_ref: string;
  readonly payload_ref: string;
  readonly payload_json: Record<string, unknown>;
  readonly state: DeliveryState;
  readonly attempts: number;
  readonly next_at: Date;
  readonly provider_ref: string | null;
  readonly last_error: Record<string, unknown> | null;
  readonly delivered_at: Date | null;
  readonly read_at: Date | null;
  readonly intent_id: string | null;
  readonly generation: string | number;
  readonly required_proof: string;
  readonly handled_at: Date | null;
  readonly proof_ref: string | null;
  readonly version: string | number;
  readonly created_at: Date;
  readonly updated_at: Date;
}

export function sha256Json(value: unknown): string {
  return crypto.createHash('sha256').update(JSON.stringify(value ?? null), 'utf8').digest('hex');
}

type DbLike = Pool | PoolClient;

export async function ensureBusinessIntent(
  db: DbLike,
  input: {
    readonly businessKey: string;
    readonly purposeRef: string;
    readonly objectRef: string;
    readonly periodKey?: string;
    readonly effectKind: string;
    readonly args: unknown;
    readonly sourceRef?: string;
    readonly ownerRef?: string | null;
    readonly selectedRef?: string | null;
    readonly previousId?: string | null;
  },
): Promise<{ intent: BusinessIntentRow; created: boolean }> {
  const argsHash = sha256Json(input.args);
  const ins = await db.query<BusinessIntentRow>(
    `INSERT INTO business_intents
       (business_key, purpose_ref, object_ref, period_key, effect_kind, args_hash,
        source_ref, previous_id, selected_ref, owner_ref, state)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)
     ON CONFLICT (business_key) DO NOTHING
     RETURNING *`,
    [
      input.businessKey,
      input.purposeRef,
      input.objectRef,
      input.periodKey ?? '',
      input.effectKind,
      argsHash,
      input.sourceRef ?? '',
      input.previousId ?? null,
      input.selectedRef ?? null,
      input.ownerRef ?? null,
      input.selectedRef ? 'SELECTED' : 'OPEN',
    ],
  );
  if (ins.rows[0]) {
    return { intent: ins.rows[0], created: true };
  }
  const existing = await db.query<BusinessIntentRow>(
    `SELECT * FROM business_intents WHERE business_key = $1`,
    [input.businessKey],
  );
  const row = existing.rows[0]!;
  if (row.args_hash !== argsHash && row.state !== 'CANCELLED') {
    throw new DeliveryIntentError(
      'INTENT_CONFLICT',
      `business_key ${input.businessKey} already bound with different arguments`,
      409,
      { existingIntentId: row.intent_id, state: row.state },
    );
  }
  return { intent: row, created: false };
}

export async function listBusinessIntents(
  pool: Pool,
  filters: { state?: string; objectRef?: string; limit?: number } = {},
): Promise<BusinessIntentRow[]> {
  const conds: string[] = [];
  const params: unknown[] = [];
  if (filters.state) {
    params.push(filters.state);
    conds.push(`state = $${params.length}`);
  }
  if (filters.objectRef) {
    params.push(filters.objectRef);
    conds.push(`object_ref = $${params.length}`);
  }
  const limit = Math.min(100, Math.max(1, Number(filters.limit ?? 50)));
  params.push(limit);
  const where = conds.length > 0 ? `WHERE ${conds.join(' AND ')}` : '';
  const res = await pool.query<BusinessIntentRow>(
    `SELECT * FROM business_intents ${where} ORDER BY updated_at DESC, intent_id DESC LIMIT $${params.length}`,
    params,
  );
  return res.rows;
}

export async function getBusinessIntent(pool: Pool, intentId: string): Promise<BusinessIntentRow | null> {
  const res = await pool.query<BusinessIntentRow>(
    `SELECT * FROM business_intents WHERE intent_id = $1`,
    [intentId],
  );
  return res.rows[0] ?? null;
}

export async function reconcileIntent(
  pool: Pool,
  intentId: string,
  input: {
    readonly observedState: 'CONFIRMED' | 'PROVEN_ABSENT' | 'UNKNOWN' | 'CANCELLED';
    readonly receiptRef?: string;
    readonly expectedVersion?: number;
  },
): Promise<BusinessIntentRow> {
  return withTransaction(pool, async (client) => {
    const locked = await client.query<BusinessIntentRow>(
      `SELECT * FROM business_intents WHERE intent_id = $1 FOR UPDATE`,
      [intentId],
    );
    const current = locked.rows[0];
    if (!current) throw new DeliveryIntentError('INTENT_NOT_FOUND', 'business intent not found', 404);
    if (input.expectedVersion !== undefined && Number(current.version) !== input.expectedVersion) {
      throw new DeliveryIntentError('VERSION_CONFLICT', 'intent version mismatch', 409, {
        currentVersion: Number(current.version),
      });
    }
    if (current.state === 'CONFIRMED' && input.observedState !== 'CONFIRMED') {
      throw new DeliveryIntentError(
        'INTENT_ALREADY_CONFIRMED',
        'confirmed intent cannot regress',
        409,
      );
    }
    const updated = await client.query<BusinessIntentRow>(
      `UPDATE business_intents
          SET state = $2::varchar,
              receipt_ref = COALESCE($3, receipt_ref),
              version = version + 1,
              updated_at = NOW(),
              next_check = CASE WHEN $2::text = 'UNKNOWN' THEN NOW() + INTERVAL '5 minutes' ELSE NULL END
        WHERE intent_id = $1
        RETURNING *`,
      [intentId, input.observedState, input.receiptRef ?? null],
    );
    return updated.rows[0]!;
  });
}

export async function previewRepeatIntent(
  pool: Pool,
  intentId: string,
): Promise<{
  originalIntentId: string;
  state: IntentState;
  canRepeat: boolean;
  duplicateImpact: string;
}> {
  const current = await getBusinessIntent(pool, intentId);
  if (!current) throw new DeliveryIntentError('INTENT_NOT_FOUND', 'business intent not found', 404);
  if (current.state === 'UNKNOWN' || current.state === 'SENT') {
    return {
      originalIntentId: current.intent_id,
      state: current.state,
      canRepeat: false,
      duplicateImpact: '上一笔效果尚未核实，禁止直接重复办理（需先 reconcile）',
    };
  }
  return {
    originalIntentId: current.intent_id,
    state: current.state,
    canRepeat: true,
    duplicateImpact:
      current.state === 'CONFIRMED'
        ? '将创建关联 previous_id 的新独立意图，原记录保留'
        : '将基于已证实未发生/已取消原意图建立新办理意图',
  };
}

export async function repeatIntent(
  pool: Pool,
  intentId: string,
  input: {
    readonly reason: string;
    readonly confirmationRef: string;
    readonly expectedVersion?: number;
  },
): Promise<{ newIntent: BusinessIntentRow; previousId: string }> {
  if (!input.confirmationRef.trim()) {
    throw new DeliveryIntentError('CONFIRMATION_REQUIRED', 'explicit confirmationRef is required', 400);
  }
  return withTransaction(pool, async (client) => {
    const locked = await client.query<BusinessIntentRow>(
      `SELECT * FROM business_intents WHERE intent_id = $1 FOR UPDATE`,
      [intentId],
    );
    const prev = locked.rows[0];
    if (!prev) throw new DeliveryIntentError('INTENT_NOT_FOUND', 'business intent not found', 404);
    if (input.expectedVersion !== undefined && Number(prev.version) !== input.expectedVersion) {
      throw new DeliveryIntentError('VERSION_CONFLICT', 'intent version mismatch', 409, {
        currentVersion: Number(prev.version),
      });
    }
    if (prev.state === 'UNKNOWN' || prev.state === 'SENT') {
      throw new DeliveryIntentError(
        'INTENT_STATE_UNVERIFIED',
        'cannot repeat an intent whose outcome is SENT or UNKNOWN; reconcile first',
        409,
        { state: prev.state },
      );
    }
    const nextRev = Number(prev.intent_rev) + 1;
    const newKey = `${prev.business_key}:repeat:${nextRev}:${crypto.randomUUID().slice(0, 8)}`;
    const ins = await client.query<BusinessIntentRow>(
      `INSERT INTO business_intents
         (business_key, purpose_ref, object_ref, period_key, effect_kind, intent_rev, args_hash,
          source_ref, previous_id, selected_ref, owner_ref, state)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, 'OPEN')
       RETURNING *`,
      [
        newKey,
        prev.purpose_ref,
        prev.object_ref,
        prev.period_key,
        prev.effect_kind,
        nextRev,
        prev.args_hash,
        `repeat:${input.confirmationRef}:${input.reason.slice(0, 120)}`,
        prev.intent_id,
        prev.selected_ref,
        prev.owner_ref,
      ],
    );
    return { newIntent: ins.rows[0]!, previousId: prev.intent_id };
  });
}

export async function recordDeliveryAttempt(
  db: DbLike,
  input: {
    readonly messageKey: string;
    readonly channelRef: string;
    readonly payloadRef: string;
    readonly payloadJson: Record<string, unknown>;
    readonly intentId?: string | null;
    readonly state: DeliveryState;
    readonly providerRef?: string | null;
    readonly proofRef?: string | null;
    readonly error?: Record<string, unknown> | null;
    readonly requiredProof?: string;
  },
): Promise<DeliveryOutboxRow> {
  const isDelivered = input.state === 'DELIVERED';
  const res = await db.query<DeliveryOutboxRow>(
    `INSERT INTO delivery_outbox
       (message_key, channel_ref, payload_ref, payload_json, state, attempts,
        provider_ref, last_error, delivered_at, intent_id, required_proof, proof_ref)
     VALUES ($1, $2, $3, $4::jsonb, $5::varchar, 1, $6, $7::jsonb,
             CASE WHEN $5::text = 'DELIVERED' THEN NOW() ELSE NULL END,
             $8, $9, $10)
     ON CONFLICT (message_key, channel_ref) DO UPDATE SET
       attempts = delivery_outbox.attempts + 1,
       state = CASE
         WHEN delivery_outbox.state = 'DELIVERED' THEN 'DELIVERED'
         ELSE EXCLUDED.state
       END,
       provider_ref = COALESCE(EXCLUDED.provider_ref, delivery_outbox.provider_ref),
       last_error = EXCLUDED.last_error,
       delivered_at = COALESCE(delivery_outbox.delivered_at, CASE WHEN $11 THEN NOW() ELSE NULL END),
       proof_ref = COALESCE(EXCLUDED.proof_ref, delivery_outbox.proof_ref),
       version = delivery_outbox.version + 1,
       updated_at = NOW()
     RETURNING *`,
    [
      input.messageKey,
      input.channelRef,
      input.payloadRef,
      JSON.stringify(input.payloadJson),
      input.state,
      input.providerRef ?? null,
      input.error ? JSON.stringify(input.error) : null,
      input.intentId ?? null,
      input.requiredProof ?? 'DELIVERED',
      input.proofRef ?? null,
      isDelivered,
    ],
  );
  return res.rows[0]!;
}

export async function listDeliveries(
  pool: Pool,
  filters: { state?: string; channelRef?: string; intentId?: string; limit?: number } = {},
): Promise<DeliveryOutboxRow[]> {
  const conds: string[] = [];
  const params: unknown[] = [];
  if (filters.state) {
    params.push(filters.state);
    conds.push(`state = $${params.length}`);
  }
  if (filters.channelRef) {
    params.push(filters.channelRef);
    conds.push(`channel_ref = $${params.length}`);
  }
  if (filters.intentId) {
    params.push(filters.intentId);
    conds.push(`intent_id = $${params.length}`);
  }
  const limit = Math.min(100, Math.max(1, Number(filters.limit ?? 50)));
  params.push(limit);
  const where = conds.length > 0 ? `WHERE ${conds.join(' AND ')}` : '';
  const res = await pool.query<DeliveryOutboxRow>(
    `SELECT * FROM delivery_outbox ${where} ORDER BY updated_at DESC, delivery_id DESC LIMIT $${params.length}`,
    params,
  );
  return res.rows;
}

export async function getDeliveryProof(
  pool: Pool,
  deliveryId: string,
): Promise<{
  delivery: DeliveryOutboxRow;
  intent: BusinessIntentRow | null;
  verifiedDelivered: boolean;
}> {
  const dRes = await pool.query<DeliveryOutboxRow>(
    `SELECT * FROM delivery_outbox WHERE delivery_id = $1`,
    [deliveryId],
  );
  const delivery = dRes.rows[0];
  if (!delivery) throw new DeliveryIntentError('DELIVERY_NOT_FOUND', 'delivery not found', 404);
  const intent = delivery.intent_id ? await getBusinessIntent(pool, delivery.intent_id) : null;
  return {
    delivery,
    intent,
    verifiedDelivered: delivery.state === 'DELIVERED' && delivery.delivered_at !== null,
  };
}

export async function reconcileDelivery(
  pool: Pool,
  deliveryId: string,
  input: {
    readonly outcome: 'DELIVERED' | 'FAILED' | 'UNKNOWN';
    readonly proofRef?: string;
    readonly providerRef?: string;
    readonly expectedVersion?: number;
  },
): Promise<DeliveryOutboxRow> {
  return withTransaction(pool, async (client) => {
    const locked = await client.query<DeliveryOutboxRow>(
      `SELECT * FROM delivery_outbox WHERE delivery_id = $1 FOR UPDATE`,
      [deliveryId],
    );
    const cur = locked.rows[0];
    if (!cur) throw new DeliveryIntentError('DELIVERY_NOT_FOUND', 'delivery not found', 404);
    if (input.expectedVersion !== undefined && Number(cur.version) !== input.expectedVersion) {
      throw new DeliveryIntentError('VERSION_CONFLICT', 'delivery version mismatch', 409, {
        currentVersion: Number(cur.version),
      });
    }
    if (cur.state === 'DELIVERED' && input.outcome !== 'DELIVERED') {
      throw new DeliveryIntentError('ALREADY_DELIVERED', 'delivered outbox item cannot regress', 409);
    }
    const upd = await client.query<DeliveryOutboxRow>(
      `UPDATE delivery_outbox
          SET state = $2::varchar,
              proof_ref = COALESCE($3, proof_ref),
              provider_ref = COALESCE($4, provider_ref),
              delivered_at = CASE WHEN $2::text = 'DELIVERED' THEN COALESCE(delivered_at, NOW()) ELSE delivered_at END,
              version = version + 1,
              updated_at = NOW()
        WHERE delivery_id = $1
        RETURNING *`,
      [deliveryId, input.outcome, input.proofRef ?? null, input.providerRef ?? null],
    );
    const next = upd.rows[0]!;
    if (next.intent_id) {
      const intentState: IntentState =
        input.outcome === 'DELIVERED'
          ? 'CONFIRMED'
          : input.outcome === 'FAILED'
            ? 'PROVEN_ABSENT'
            : 'UNKNOWN';
      await client.query(
        `UPDATE business_intents
            SET state = CASE WHEN state = 'CONFIRMED' THEN 'CONFIRMED' ELSE $2::varchar END,
                receipt_ref = COALESCE($3, receipt_ref),
                version = version + 1,
                updated_at = NOW()
          WHERE intent_id = $1`,
        [next.intent_id, intentState, input.proofRef ?? null],
      );
    }
    return next;
  });
}

export async function retryDelivery(
  pool: Pool,
  deliveryId: string,
  input: {
    readonly absenceEvidenceRef?: string;
    readonly expectedVersion?: number;
    readonly sendFn?: (row: DeliveryOutboxRow) => Promise<{ delivered: boolean; providerRef?: string; reason?: string }>;
  },
): Promise<DeliveryOutboxRow> {
  const locked = await withTransaction(pool, async (client) => {
    const res = await client.query<DeliveryOutboxRow>(
      `SELECT * FROM delivery_outbox WHERE delivery_id = $1 FOR UPDATE`,
      [deliveryId],
    );
    const cur = res.rows[0];
    if (!cur) throw new DeliveryIntentError('DELIVERY_NOT_FOUND', 'delivery not found', 404);
    if (input.expectedVersion !== undefined && Number(cur.version) !== input.expectedVersion) {
      throw new DeliveryIntentError('VERSION_CONFLICT', 'delivery version mismatch', 409, {
        currentVersion: Number(cur.version),
      });
    }
    if (cur.state === 'DELIVERED') {
      throw new DeliveryIntentError('ALREADY_DELIVERED', 'already delivered; will not resend', 409);
    }
    if (cur.state === 'UNKNOWN' && !input.absenceEvidenceRef) {
      throw new DeliveryIntentError(
        'DELIVERY_UNKNOWN_UNRECONCILED',
        'delivery outcome is UNKNOWN; reconcile or provide absenceEvidenceRef before retrying',
        409,
      );
    }
    if (cur.state !== 'FAILED' && cur.state !== 'PENDING' && !input.absenceEvidenceRef) {
      throw new DeliveryIntentError('DELIVERY_NOT_RETRYABLE', `cannot retry delivery in ${cur.state}`, 409);
    }
    const bumped = await client.query<DeliveryOutboxRow>(
      `UPDATE delivery_outbox
          SET attempts = attempts + 1,
              generation = generation + 1,
              state = 'SENT',
              version = version + 1,
              updated_at = NOW()
        WHERE delivery_id = $1
        RETURNING *`,
      [deliveryId],
    );
    return bumped.rows[0]!;
  });

  if (!input.sendFn) return locked;
  const outcome = await input.sendFn(locked);
  return reconcileDelivery(pool, deliveryId, {
    outcome: outcome.delivered ? 'DELIVERED' : 'FAILED',
    ...(outcome.providerRef ? { providerRef: outcome.providerRef } : {}),
  });
}

export async function scanUnreconciledDeliveries(pool: Pool, limit = 20): Promise<number> {
  const res = await pool.query<DeliveryOutboxRow>(
    `SELECT * FROM delivery_outbox
      WHERE state = 'UNKNOWN' AND next_at <= NOW()
      ORDER BY next_at ASC LIMIT $1`,
    [limit],
  );
  let checked = 0;
  for (const row of res.rows) {
    await pool.query(
      `UPDATE delivery_outbox SET next_at = NOW() + INTERVAL '5 minutes', updated_at = NOW() WHERE delivery_id = $1`,
      [row.delivery_id],
    );
    checked += 1;
  }
  return checked;
}
