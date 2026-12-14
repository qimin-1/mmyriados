/**
 * Decision items (V7.2 §02.5, D92): a suggestion that can wait for the owner.
 *
 * The approval table is the short-lived half of a decision — minutes to hours, frozen
 * arguments, one verdict. A "publish this tomorrow, deadline noon" suggestion is the
 * long half: it may cross a night, has a real business deadline, and creating it grants
 * no execution right. This module keeps that half. Opening an approval happens only on
 * an explicit check, and the approval never outlives the business deadline.
 */
import { withTransaction } from '@ai-town/kernel-core';
import type { Pool, PoolClient } from 'pg';
import { approvalExpiresAt } from './approval-ttl.js';

export type DecisionStatus = 'OPEN' | 'APPROVAL_PENDING' | 'CLOSED' | 'EXPIRED' | 'WITHDRAWN';

export interface DecisionRow {
  decision_id: string;
  source_key: string;
  purpose: string;
  subject_ref: Record<string, unknown>;
  source_ref: Record<string, unknown>;
  responsible_ref: string | null;
  proposed_action: {
    agentId?: string;
    zoneId?: string;
    riskCategory?: string;
    actionSummary?: string;
    callArgs?: Record<string, unknown>;
  };
  business_deadline: Date | null;
  next_reminder_at: Date | null;
  status: DecisionStatus;
  approval_id: string | null;
  revision: number;
  created_at: Date;
  updated_at: Date;
}

export interface CreateDecisionInput {
  readonly sourceKey: string;
  readonly purpose: string;
  readonly subjectRef?: Record<string, unknown>;
  readonly sourceRef?: Record<string, unknown>;
  readonly responsibleRef?: string | null;
  readonly proposedAction?: DecisionRow['proposed_action'];
  readonly businessDeadline?: Date | null;
  readonly nextReminderAt?: Date | null;
}

export class DecisionError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly status = 409,
    readonly detail?: unknown,
  ) {
    super(message);
  }
}

export async function createDecisionItem(
  pool: Pool,
  input: CreateDecisionInput,
): Promise<{ decision: DecisionRow; created: boolean }> {
  if (!input.purpose.trim()) {
    throw new DecisionError('DECISION_PURPOSE_MISSING', 'a decision item needs a purpose', 400);
  }
  const inserted = await pool.query<DecisionRow>(
    `INSERT INTO decision_items
       (source_key, purpose, subject_ref, source_ref, responsible_ref,
        proposed_action, business_deadline, next_reminder_at)
     VALUES ($1, $2, $3::jsonb, $4::jsonb, $5, $6::jsonb, $7, $8)
     ON CONFLICT (source_key) DO NOTHING
     RETURNING *`,
    [
      input.sourceKey,
      input.purpose,
      JSON.stringify(input.subjectRef ?? {}),
      JSON.stringify(input.sourceRef ?? {}),
      input.responsibleRef ?? null,
      JSON.stringify(input.proposedAction ?? {}),
      input.businessDeadline ?? null,
      input.nextReminderAt ?? null,
    ],
  );
  const fresh = inserted.rows[0];
  if (fresh) return { decision: fresh, created: true };
  const existing = await pool.query<DecisionRow>(
    `SELECT * FROM decision_items WHERE source_key = $1`,
    [input.sourceKey],
  );
  return { decision: existing.rows[0]!, created: false };
}

export async function listDecisionItems(
  pool: Pool,
  filter: { status?: string; limit?: number } = {},
): Promise<DecisionRow[]> {
  const limit = Math.max(1, Math.min(500, filter.limit ?? 100));
  if (filter.status) {
    const res = await pool.query<DecisionRow>(
      `SELECT * FROM decision_items WHERE status = $1 ORDER BY created_at DESC LIMIT $2`,
      [filter.status, limit],
    );
    return res.rows;
  }
  const res = await pool.query<DecisionRow>(
    `SELECT * FROM decision_items ORDER BY created_at DESC LIMIT $1`,
    [limit],
  );
  return res.rows;
}

export async function getDecisionItem(pool: Pool, id: string): Promise<DecisionRow | null> {
  const res = await pool.query<DecisionRow>(`SELECT * FROM decision_items WHERE decision_id = $1`, [
    id,
  ]);
  return res.rows[0] ?? null;
}

/**
 * "Check and handle": re-read the deadline, then open one short-lived approval.
 *
 * §02.5: viewing is read-only; only this explicit action creates execution rights, and
 * the approval's expiry is clamped to the business deadline (whichever is earlier).
 */
/** Either an approval was opened, or the item is past its deadline and was marked so. */
export type CheckOpenResult =
  | { readonly ok: true; readonly decision: DecisionRow; readonly approvalId: string }
  | { readonly ok: false; readonly code: string; readonly message: string; readonly decision: DecisionRow };

export async function checkAndOpen(
  pool: Pool,
  decisionId: string,
  options: { ttlMinutes?: number; now?: Date } = {},
): Promise<CheckOpenResult> {
  const now = options.now ?? new Date();
  return withTransaction(pool, async (client: PoolClient) => {
    const locked = await client.query<DecisionRow>(
      `SELECT * FROM decision_items WHERE decision_id = $1 FOR UPDATE`,
      [decisionId],
    );
    const decision = locked.rows[0];
    if (!decision) throw new DecisionError('DECISION_NOT_FOUND', 'decision item not found', 404);
    if (decision.status === 'CLOSED' || decision.status === 'WITHDRAWN') {
      throw new DecisionError('DECISION_CLOSED', `a ${decision.status} item cannot be opened`, 409);
    }
    if (decision.status === 'APPROVAL_PENDING') {
      throw new DecisionError('DECISION_ALREADY_PENDING', 'an approval is already open', 409, {
        approvalId: decision.approval_id,
      });
    }
    if (decision.business_deadline && decision.business_deadline.getTime() <= now.getTime()) {
      /*
       * Return the expiry instead of throwing it.
       *
       * Throwing here rolled the transaction back, so the item stayed OPEN and the next
       * screen still offered it — the failure was reported but not recorded. The
       * expired row is the fact; it must commit.
       */
      const expired = await markExpired(client, decisionId);
      return {
        ok: false,
        code: 'DECISION_EXPIRED',
        message: 'the business deadline has passed',
        decision: expired,
      };
    }
    const action = decision.proposed_action ?? {};
    if (!action.agentId || !action.zoneId || !action.riskCategory || !action.actionSummary) {
      throw new DecisionError(
        'DECISION_ACTION_INCOMPLETE',
        'the item does not carry agent, zone, risk and summary for an approval',
        409,
      );
    }

    const ttl = approvalExpiresAt(options.ttlMinutes ?? 12 * 60);
    const expiresAt =
      ttl && decision.business_deadline && decision.business_deadline < ttl
        ? decision.business_deadline
        : ttl;
    const approval = await client.query<{ approval_id: string }>(
      `INSERT INTO approval_requests
         (agent_id, zone_id, risk_category, action_summary, frozen_call_args, expires_at)
       VALUES ($1, $2, $3, $4, $5::jsonb, $6)
       RETURNING approval_id`,
      [
        action.agentId,
        action.zoneId,
        action.riskCategory,
        action.actionSummary,
        JSON.stringify(action.callArgs ?? {}),
        expiresAt,
      ],
    );
    const approvalId = approval.rows[0]!.approval_id;
    const updated = await client.query<DecisionRow>(
      `UPDATE decision_items
          SET status = 'APPROVAL_PENDING', approval_id = $2,
              revision = revision + 1, updated_at = NOW()
        WHERE decision_id = $1
        RETURNING *`,
      [decisionId, approvalId],
    );
    return { ok: true, decision: updated.rows[0]!, approvalId };
  });
}

/** Reminder only: §02.5 says snoozing extends no authorization. */
export async function snoozeDecision(
  pool: Pool,
  decisionId: string,
  minutes: number,
  now = new Date(),
): Promise<DecisionRow> {
  if (!Number.isFinite(minutes) || minutes < 5 || minutes > 7 * 24 * 60) {
    throw new DecisionError('DECISION_SNOOZE_INVALID', 'snooze accepts 5 minutes to 7 days', 400);
  }
  const res = await pool.query<DecisionRow>(
    `UPDATE decision_items
        SET next_reminder_at = $2, revision = revision + 1, updated_at = NOW()
      WHERE decision_id = $1 AND status IN ('OPEN', 'APPROVAL_PENDING')
      RETURNING *`,
    [decisionId, new Date(now.getTime() + minutes * 60_000)],
  );
  const row = res.rows[0];
  if (!row) throw new DecisionError('DECISION_NOT_OPEN', 'only an open item can be snoozed', 409);
  return row;
}

export async function withdrawDecision(
  pool: Pool,
  decisionId: string,
  reason?: string,
): Promise<DecisionRow> {
  return withTransaction(pool, async (client: PoolClient) => {
    const locked = await client.query<DecisionRow>(
      `SELECT * FROM decision_items WHERE decision_id = $1 FOR UPDATE`,
      [decisionId],
    );
    const decision = locked.rows[0];
    if (!decision) throw new DecisionError('DECISION_NOT_FOUND', 'decision item not found', 404);
    if (decision.status === 'APPROVAL_PENDING') {
      // Withdrawing the item would leave a live approval pointing at nothing. The
      // approval has its own withdraw path; this one refuses and says so.
      throw new DecisionError(
        'DECISION_HAS_APPROVAL',
        'an approval is open; withdraw or decide it first',
        409,
        { approvalId: decision.approval_id },
      );
    }
    if (decision.status !== 'OPEN') {
      throw new DecisionError('DECISION_NOT_OPEN', `a ${decision.status} item cannot be withdrawn`, 409);
    }
    const updated = await client.query<DecisionRow>(
      `UPDATE decision_items
          SET status = 'WITHDRAWN', source_ref = source_ref || $2::jsonb,
              revision = revision + 1, updated_at = NOW()
        WHERE decision_id = $1
        RETURNING *`,
      [decisionId, JSON.stringify({ withdrawReason: reason ?? null })],
    );
    return updated.rows[0]!;
  });
}

/** Closes an item once its approval is no longer pending. */
export async function closeDecision(
  pool: Pool,
  decisionId: string,
  reason?: string,
): Promise<DecisionRow> {
  return withTransaction(pool, async (client: PoolClient) => {
    const locked = await client.query<DecisionRow>(
      `SELECT * FROM decision_items WHERE decision_id = $1 FOR UPDATE`,
      [decisionId],
    );
    const decision = locked.rows[0];
    if (!decision) throw new DecisionError('DECISION_NOT_FOUND', 'decision item not found', 404);
    if (decision.approval_id) {
      const approval = await client.query<{ status: string }>(
        `SELECT status FROM approval_requests WHERE approval_id = $1`,
        [decision.approval_id],
      );
      if (approval.rows[0]?.status === 'PENDING') {
        throw new DecisionError(
          'DECISION_APPROVAL_PENDING',
          'the linked approval is still pending; decide it first',
          409,
        );
      }
    }
    const updated = await client.query<DecisionRow>(
      `UPDATE decision_items
          SET status = 'CLOSED', source_ref = source_ref || $2::jsonb,
              revision = revision + 1, updated_at = NOW()
        WHERE decision_id = $1
        RETURNING *`,
      [decisionId, JSON.stringify({ closeReason: reason ?? null })],
    );
    return updated.rows[0]!;
  });
}

/** Sweeps items whose business deadline passed while nobody was looking. */
export async function expireDecisionItems(pool: Pool, now = new Date()): Promise<number> {
  const res = await pool.query(
    `UPDATE decision_items
        SET status = 'EXPIRED', revision = revision + 1, updated_at = NOW()
      WHERE status = 'OPEN' AND business_deadline IS NOT NULL AND business_deadline <= $1`,
    [now],
  );
  return res.rowCount ?? 0;
}

async function markExpired(client: PoolClient, decisionId: string): Promise<DecisionRow> {
  const res = await client.query<DecisionRow>(
    `UPDATE decision_items
        SET status = 'EXPIRED', revision = revision + 1, updated_at = NOW()
      WHERE decision_id = $1
      RETURNING *`,
    [decisionId],
  );
  return res.rows[0]!;
}
