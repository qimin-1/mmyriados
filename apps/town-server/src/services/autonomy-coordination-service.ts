/**
 * Reliable waits (D85), cross-zone handover receipts (D95), and async job views (D48).
 *
 * Closes T73 (single-successor resume_key), T79 (per-consumer handover proof & redeliver),
 * and provides the runtime backing for /api/waits, /api/handover-receipts, and /api/jobs.
 */
import crypto from 'node:crypto';
import { withTransaction } from '@ai-town/kernel-core';
import type { Pool, PoolClient } from 'pg';

export class CoordinationError extends Error {
  constructor(
    public readonly code: string,
    message: string,
    public readonly status: number,
    public readonly detail?: unknown,
  ) {
    super(message);
    this.name = 'CoordinationError';
  }
}

export interface DueActionRow {
  readonly wait_id: string;
  readonly subject_ref: string;
  readonly kind: string;
  readonly condition_spec: Record<string, unknown>;
  readonly deadline: Date;
  readonly fallback: Record<string, unknown>;
  readonly state: string;
  readonly version_ref: string | number;
  readonly mode: string;
  readonly owner_ref: string;
  readonly next_check: Date;
  readonly last_check: Date | null;
  readonly last_progress: Date | null;
  readonly satisfied_at: Date | null;
  readonly no_progress: number;
  readonly resume_key: string | null;
  readonly successor_ref: string | null;
  readonly version: string | number;
  readonly created_at: Date;
  readonly updated_at: Date;
}

export interface HandoverReceiptRow {
  readonly handover_id: string;
  readonly business_key: string;
  readonly consumer_id: string;
  readonly subscription_rev: string | number;
  readonly required: boolean;
  readonly owner_ref: string;
  readonly claimed_at: Date | null;
  readonly payload_ref: string;
  readonly payload_hash: string;
  readonly validity: Record<string, unknown>;
  readonly deadline: Date | null;
  readonly received_at: Date | null;
  readonly handled_at: Date | null;
  readonly result_ref: string | null;
  readonly state: string;
  readonly attempts: number;
  readonly next_check: Date | null;
  readonly version: string | number;
  readonly created_at: Date;
  readonly updated_at: Date;
}

export interface AsyncJobRow {
  readonly job_id: string;
  readonly segment_id: string | null;
  readonly task_id: string | null;
  readonly zone_id: string | null;
  readonly instance_id: string | null;
  readonly handle: string | null;
  readonly backend_key: string | null;
  readonly state: string;
  readonly resources: Record<string, unknown>;
  readonly progress: Record<string, unknown>;
  readonly heartbeat_at: Date;
  readonly deadline: Date;
  readonly result_ref: string | null;
  readonly last_report_seq: string | number;
  readonly start_key: string;
  readonly requested_at: Date;
  readonly started_at: Date | null;
  readonly version: string | number;
}

type DbLike = Pool | PoolClient;

export async function createWait(
  db: DbLike,
  input: {
    readonly subjectRef: string;
    readonly kind: string;
    readonly conditionSpec: Record<string, unknown>;
    readonly deadline: Date;
    readonly ownerRef: string;
    readonly mode?: 'AUTO' | 'MANUAL';
    readonly resumeKey?: string | null;
    readonly fallback?: Record<string, unknown>;
  },
): Promise<DueActionRow> {
  const res = await db.query<DueActionRow>(
    `INSERT INTO due_actions
       (subject_ref, kind, condition_spec, deadline, fallback, mode, owner_ref, resume_key)
     VALUES ($1, $2, $3::jsonb, $4, $5::jsonb, $6, $7, $8)
     ON CONFLICT (resume_key) WHERE resume_key IS NOT NULL DO UPDATE
       SET updated_at = due_actions.updated_at
     RETURNING *`,
    [
      input.subjectRef,
      input.kind,
      JSON.stringify(input.conditionSpec),
      input.deadline.toISOString(),
      JSON.stringify(input.fallback ?? {}),
      input.mode ?? 'AUTO',
      input.ownerRef,
      input.resumeKey ?? null,
    ],
  );
  return res.rows[0]!;
}

export async function listWaits(
  pool: Pool,
  filters: { state?: string; subjectRef?: string; limit?: number } = {},
): Promise<DueActionRow[]> {
  const conds: string[] = [];
  const params: unknown[] = [];
  if (filters.state) {
    params.push(filters.state);
    conds.push(`state = $${params.length}`);
  }
  if (filters.subjectRef) {
    params.push(filters.subjectRef);
    conds.push(`subject_ref = $${params.length}`);
  }
  const limit = Math.min(100, Math.max(1, Number(filters.limit ?? 50)));
  params.push(limit);
  const where = conds.length > 0 ? `WHERE ${conds.join(' AND ')}` : '';
  const res = await pool.query<DueActionRow>(
    `SELECT * FROM due_actions ${where} ORDER BY next_check ASC, wait_id DESC LIMIT $${params.length}`,
    params,
  );
  return res.rows;
}

export async function getWait(pool: Pool, waitId: string): Promise<DueActionRow | null> {
  const res = await pool.query<DueActionRow>(`SELECT * FROM due_actions WHERE wait_id = $1`, [waitId]);
  return res.rows[0] ?? null;
}

export async function recheckWait(
  pool: Pool,
  waitId: string,
  input: {
    readonly satisfied?: boolean;
    readonly successorRef?: string;
    readonly resumeKey?: string;
    readonly progressNote?: string;
    readonly now?: Date;
  } = {},
): Promise<{ wait: DueActionRow; successorCreated: boolean }> {
  const now = input.now ?? new Date();
  return withTransaction(pool, async (client) => {
    const locked = await client.query<DueActionRow>(
      `SELECT * FROM due_actions WHERE wait_id = $1 FOR UPDATE`,
      [waitId],
    );
    const cur = locked.rows[0];
    if (!cur) throw new CoordinationError('WAIT_NOT_FOUND', 'wait not found', 404);
    if (cur.state !== 'WAITING') {
      return { wait: cur, successorCreated: false };
    }
    if (now >= new Date(cur.deadline)) {
      const timedOut = await client.query<DueActionRow>(
        `UPDATE due_actions
            SET state = 'TIMED_OUT',
                last_check = $2,
                version = version + 1,
                updated_at = NOW()
          WHERE wait_id = $1
          RETURNING *`,
        [waitId, now.toISOString()],
      );
      return { wait: timedOut.rows[0]!, successorCreated: false };
    }

    const cond = cur.condition_spec;
    const condSatisfied =
      input.satisfied === true ||
      (typeof cond['readyAt'] === 'string' && new Date(cond['readyAt']) <= now);

    if (condSatisfied) {
      const resumeKey = input.resumeKey ?? cur.resume_key ?? `wait:${waitId}`;
      const successor = input.successorRef ?? cur.successor_ref ?? `resume:${waitId}`;
      const dup = await client.query<{ wait_id: string }>(
        `SELECT wait_id FROM due_actions WHERE resume_key = $1 AND wait_id <> $2`,
        [resumeKey, waitId],
      );
      if (dup.rows[0]) {
        const sup = await client.query<DueActionRow>(
          `UPDATE due_actions
              SET state = 'SUPERSEDED',
                  last_check = $2,
                  version = version + 1,
                  updated_at = NOW()
            WHERE wait_id = $1
            RETURNING *`,
          [waitId, now.toISOString()],
        );
        return { wait: sup.rows[0]!, successorCreated: false };
      }
      const sat = await client.query<DueActionRow>(
        `UPDATE due_actions
            SET state = 'SATISFIED',
                satisfied_at = $2,
                last_check = $2,
                last_progress = $2,
                resume_key = $3,
                successor_ref = $4,
                version = version + 1,
                updated_at = NOW()
          WHERE wait_id = $1
          RETURNING *`,
        [waitId, now.toISOString(), resumeKey, successor],
      );
      return { wait: sat.rows[0]!, successorCreated: cur.successor_ref === null };
    }

    const bumpNoProgress = input.progressNote ? 0 : cur.no_progress + 1;
    const upd = await client.query<DueActionRow>(
      `UPDATE due_actions
          SET last_check = $2,
              next_check = $3,
              last_progress = CASE WHEN $4 THEN $2 ELSE last_progress END,
              no_progress = $5,
              version = version + 1,
              updated_at = NOW()
        WHERE wait_id = $1
        RETURNING *`,
      [
        waitId,
        now.toISOString(),
        new Date(now.getTime() + 60_000).toISOString(),
        Boolean(input.progressNote),
        bumpNoProgress,
      ],
    );
    return { wait: upd.rows[0]!, successorCreated: false };
  });
}

export async function scanDueWaits(pool: Pool, now = new Date(), limit = 25): Promise<number> {
  const res = await pool.query<{ wait_id: string }>(
    `SELECT wait_id FROM due_actions
      WHERE state = 'WAITING' AND next_check <= $1
      ORDER BY next_check ASC LIMIT $2`,
    [now.toISOString(), limit],
  );
  let checked = 0;
  for (const row of res.rows) {
    await recheckWait(pool, row.wait_id, { now }).catch(() => undefined);
    checked += 1;
  }
  return checked;
}

export async function recordHandoverReceipt(
  db: DbLike,
  input: {
    readonly businessKey: string;
    readonly consumerId: string;
    readonly required?: boolean;
    readonly ownerRef?: string;
    readonly payloadRef: string;
    readonly payloadHash?: string;
    readonly deadline?: Date | null;
    readonly state?: 'PENDING' | 'RECEIVED' | 'HANDLED' | 'BLOCKED' | 'EXPIRED' | 'WAIVED';
    readonly resultRef?: string | null;
  },
): Promise<HandoverReceiptRow> {
  const hash =
    input.payloadHash ??
    crypto.createHash('sha256').update(input.payloadRef, 'utf8').digest('hex');
  const st = input.state ?? 'PENDING';
  const res = await db.query<HandoverReceiptRow>(
    `INSERT INTO handover_receipts
       (business_key, consumer_id, required, owner_ref, payload_ref, payload_hash,
        deadline, received_at, handled_at, result_ref, state, attempts)
     VALUES ($1, $2, $3, $4, $5, $6, $7,
             CASE WHEN $8::text IN ('RECEIVED', 'HANDLED') THEN NOW() ELSE NULL END,
             CASE WHEN $8::text = 'HANDLED' THEN NOW() ELSE NULL END,
             $9, $8::varchar, 1)
     ON CONFLICT (business_key, consumer_id) DO UPDATE SET
       state = CASE
         WHEN handover_receipts.state = 'HANDLED' THEN 'HANDLED'
         ELSE EXCLUDED.state
       END,
       received_at = COALESCE(handover_receipts.received_at, EXCLUDED.received_at),
       handled_at = COALESCE(handover_receipts.handled_at, EXCLUDED.handled_at),
       result_ref = COALESCE(EXCLUDED.result_ref, handover_receipts.result_ref),
       attempts = handover_receipts.attempts + 1,
       version = handover_receipts.version + 1,
       updated_at = NOW()
     RETURNING *`,
    [
      input.businessKey,
      input.consumerId,
      input.required ?? true,
      input.ownerRef ?? '',
      input.payloadRef,
      hash,
      input.deadline ? input.deadline.toISOString() : null,
      st,
      input.resultRef ?? null,
    ],
  );
  return res.rows[0]!;
}

export async function listHandoverReceipts(
  pool: Pool,
  filters: { businessKey?: string; consumerId?: string; state?: string; limit?: number } = {},
): Promise<HandoverReceiptRow[]> {
  const conds: string[] = [];
  const params: unknown[] = [];
  if (filters.businessKey) {
    params.push(filters.businessKey);
    conds.push(`business_key = $${params.length}`);
  }
  if (filters.consumerId) {
    params.push(filters.consumerId);
    conds.push(`consumer_id = $${params.length}`);
  }
  if (filters.state) {
    params.push(filters.state);
    conds.push(`state = $${params.length}`);
  }
  const limit = Math.min(100, Math.max(1, Number(filters.limit ?? 50)));
  params.push(limit);
  const where = conds.length > 0 ? `WHERE ${conds.join(' AND ')}` : '';
  const res = await pool.query<HandoverReceiptRow>(
    `SELECT * FROM handover_receipts ${where} ORDER BY updated_at DESC, handover_id DESC LIMIT $${params.length}`,
    params,
  );
  return res.rows;
}

export async function recheckHandover(
  pool: Pool,
  handoverId: string,
  input: {
    readonly state?: 'RECEIVED' | 'HANDLED' | 'BLOCKED' | 'EXPIRED' | 'WAIVED';
    readonly resultRef?: string;
  } = {},
): Promise<{
  handover: HandoverReceiptRow;
  siblings: { totalRequired: number; handledRequired: number; allRequiredHandled: boolean };
}> {
  return withTransaction(pool, async (client) => {
    const locked = await client.query<HandoverReceiptRow>(
      `SELECT * FROM handover_receipts WHERE handover_id = $1 FOR UPDATE`,
      [handoverId],
    );
    const cur = locked.rows[0];
    if (!cur) throw new CoordinationError('HANDOVER_NOT_FOUND', 'handover receipt not found', 404);
    let current = cur;
    if (input.state && cur.state !== 'HANDLED') {
      if (input.state === 'HANDLED' && !input.resultRef && !cur.result_ref) {
        throw new CoordinationError(
          'HANDOVER_RESULT_REQUIRED',
          'HANDLED state requires a verifiable resultRef',
          400,
        );
      }
      const upd = await client.query<HandoverReceiptRow>(
        `UPDATE handover_receipts
            SET state = $2::varchar,
                received_at = COALESCE(received_at, CASE WHEN $2::text IN ('RECEIVED','HANDLED') THEN NOW() ELSE NULL END),
                handled_at = CASE WHEN $2::text = 'HANDLED' THEN COALESCE(handled_at, NOW()) ELSE handled_at END,
                result_ref = COALESCE($3, result_ref),
                version = version + 1,
                updated_at = NOW()
          WHERE handover_id = $1
          RETURNING *`,
        [handoverId, input.state, input.resultRef ?? null],
      );
      current = upd.rows[0]!;
    }
    const sibs = await client.query<{ total_req: string; handled_req: string }>(
      `SELECT COUNT(*) FILTER (WHERE required)::text AS total_req,
              COUNT(*) FILTER (WHERE required AND state = 'HANDLED')::text AS handled_req
         FROM handover_receipts
        WHERE business_key = $1`,
      [current.business_key],
    );
    const totalRequired = Number(sibs.rows[0]?.total_req ?? 0);
    const handledRequired = Number(sibs.rows[0]?.handled_req ?? 0);
    return {
      handover: current,
      siblings: {
        totalRequired,
        handledRequired,
        allRequiredHandled: totalRequired > 0 && handledRequired >= totalRequired,
      },
    };
  });
}

export async function redeliverHandover(
  pool: Pool,
  handoverId: string,
): Promise<{ handover: HandoverReceiptRow; action: 'REDELIVERED' | 'CHECK_EXISTING' | 'ALREADY_HANDLED' }> {
  return withTransaction(pool, async (client) => {
    const locked = await client.query<HandoverReceiptRow>(
      `SELECT * FROM handover_receipts WHERE handover_id = $1 FOR UPDATE`,
      [handoverId],
    );
    const cur = locked.rows[0];
    if (!cur) throw new CoordinationError('HANDOVER_NOT_FOUND', 'handover receipt not found', 404);
    if (cur.state === 'HANDLED') {
      // T79: never redo an already-handled consumer.
      return { handover: cur, action: 'ALREADY_HANDLED' };
    }
    if (cur.state === 'RECEIVED') {
      // T79: received-but-unhandled queries existing handler rather than re-executing business work.
      const bumped = await client.query<HandoverReceiptRow>(
        `UPDATE handover_receipts SET next_check = NOW(), updated_at = NOW() WHERE handover_id = $1 RETURNING *`,
        [handoverId],
      );
      return { handover: bumped.rows[0]!, action: 'CHECK_EXISTING' };
    }
    const redel = await client.query<HandoverReceiptRow>(
      `UPDATE handover_receipts
          SET state = 'RECEIVED',
              received_at = COALESCE(received_at, NOW()),
              attempts = attempts + 1,
              version = version + 1,
              updated_at = NOW()
        WHERE handover_id = $1
        RETURNING *`,
      [handoverId],
    );
    return { handover: redel.rows[0]!, action: 'REDELIVERED' };
  });
}

export async function listAsyncJobs(
  pool: Pool,
  filters: { taskId?: string; zoneId?: string; state?: string; limit?: number } = {},
): Promise<AsyncJobRow[]> {
  const conds: string[] = [];
  const params: unknown[] = [];
  if (filters.taskId) {
    params.push(filters.taskId);
    conds.push(`task_id = $${params.length}`);
  }
  if (filters.zoneId) {
    params.push(filters.zoneId);
    conds.push(`zone_id = $${params.length}`);
  }
  if (filters.state) {
    params.push(filters.state);
    conds.push(`state = $${params.length}`);
  }
  const limit = Math.min(100, Math.max(1, Number(filters.limit ?? 50)));
  params.push(limit);
  const where = conds.length > 0 ? `WHERE ${conds.join(' AND ')}` : '';
  const res = await pool.query<AsyncJobRow>(
    `SELECT * FROM async_jobs ${where} ORDER BY requested_at DESC LIMIT $${params.length}`,
    params,
  );
  return res.rows;
}

export async function getAsyncJob(pool: Pool, jobId: string): Promise<AsyncJobRow | null> {
  const res = await pool.query<AsyncJobRow>(`SELECT * FROM async_jobs WHERE job_id = $1`, [jobId]);
  return res.rows[0] ?? null;
}

export async function refreshAsyncJob(pool: Pool, jobId: string): Promise<AsyncJobRow> {
  const res = await pool.query<AsyncJobRow>(
    `UPDATE async_jobs
        SET heartbeat_at = NOW(),
            state = CASE
              WHEN state = 'RUNNING' AND deadline < NOW() THEN 'UNKNOWN'
              ELSE state
            END,
            version = version + 1
      WHERE job_id = $1
      RETURNING *`,
    [jobId],
  );
  const row = res.rows[0];
  if (!row) throw new CoordinationError('JOB_NOT_FOUND', 'async job not found', 404);
  return row;
}

export async function cancelAsyncJob(pool: Pool, jobId: string, reason = 'owner_cancelled'): Promise<AsyncJobRow> {
  const res = await pool.query<AsyncJobRow>(
    `UPDATE async_jobs
        SET state = CASE
              WHEN state IN ('SUCCEEDED', 'FAILED', 'CANCELLED') THEN state
              ELSE 'CANCELLED'
            END,
            progress = progress || $2::jsonb,
            version = version + 1
      WHERE job_id = $1
      RETURNING *`,
    [jobId, JSON.stringify({ cancelReason: reason, cancelledAt: new Date().toISOString() })],
  );
  const row = res.rows[0];
  if (!row) throw new CoordinationError('JOB_NOT_FOUND', 'async job not found', 404);
  return row;
}
