/**
 * Unified intake (V7.2 §04.4, D86).
 *
 * A request that no zone can serve yet still needs an identity the owner can quote,
 * a state that tells the truth about why it waits, and one row that later binds to
 * the goal or task that finally serves it. That is this module: no dispatch, no
 * model calls — just the durable request and its guarded state machine.
 */
import { withTransaction } from '@ai-town/kernel-core';
import type { Pool, PoolClient } from 'pg';

export type IntakeStatus =
  | 'RECEIVED'
  | 'NEEDS_INPUT'
  | 'WAITING_CAPABILITY'
  | 'WAITING_AUTH'
  | 'READY'
  | 'BOUND'
  | 'CANCELLED'
  | 'SUPERSEDED'
  | 'EXPIRED';

export type IntakeSourceKind = 'OWNER_CHAT' | 'API' | 'SCHEDULE' | 'EDGE' | 'WAR_ROOM';

export interface IntakeRow {
  intake_id: string;
  source_key: string;
  source_kind: IntakeSourceKind;
  source_ref: Record<string, unknown>;
  parent_intake_id: string | null;
  node_key: string | null;
  slot_key: string | null;
  requirement_rev: number;
  status: IntakeStatus;
  raw_request: string;
  normalized_request: Record<string, unknown>;
  owner_ref: string | null;
  campaign_id: string | null;
  task_id: string | null;
  blocker: Record<string, unknown>;
  next_review_at: Date | null;
  version: number;
  created_at: Date;
  updated_at: Date;
}

export interface CreateIntakeInput {
  readonly sourceKey: string;
  readonly sourceKind: IntakeSourceKind;
  readonly rawRequest: string;
  readonly sourceRef?: Record<string, unknown>;
  readonly normalizedRequest?: Record<string, unknown>;
  readonly ownerRef?: string | null;
  readonly parentIntakeId?: string | null;
  readonly nodeKey?: string | null;
  readonly slotKey?: string | null;
  readonly nextReviewAt?: Date | null;
}

export class IntakeError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly status = 409,
    readonly detail?: unknown,
  ) {
    super(message);
  }
}

/** Terminal states take no transitions except `recheck`. */
const TERMINAL: ReadonlySet<IntakeStatus> = new Set(['BOUND', 'CANCELLED', 'SUPERSEDED', 'EXPIRED']);

export async function createIntake(
  pool: Pool,
  input: CreateIntakeInput,
): Promise<{ intake: IntakeRow; created: boolean }> {
  if (!input.sourceKey.trim()) {
    throw new IntakeError('INTAKE_KEY_MISSING', 'an intake needs its source key', 400);
  }
  if (!input.rawRequest.trim()) {
    throw new IntakeError('INTAKE_REQUEST_MISSING', 'an intake keeps the original request', 400);
  }
  const inserted = await pool.query<IntakeRow>(
    `INSERT INTO service_intakes
       (source_key, source_kind, source_ref, parent_intake_id, node_key, slot_key,
        raw_request, normalized_request, owner_ref, next_review_at)
     VALUES ($1, $2, $3::jsonb, $4, $5, $6, $7, $8::jsonb, $9, $10)
     ON CONFLICT (source_key) DO NOTHING
     RETURNING *`,
    [
      input.sourceKey,
      input.sourceKind,
      JSON.stringify(input.sourceRef ?? {}),
      input.parentIntakeId ?? null,
      input.nodeKey ?? null,
      input.slotKey ?? null,
      input.rawRequest,
      JSON.stringify(input.normalizedRequest ?? {}),
      input.ownerRef ?? null,
      input.nextReviewAt ?? null,
    ],
  );
  const fresh = inserted.rows[0];
  if (fresh) return { intake: fresh, created: true };
  const existing = await pool.query<IntakeRow>(
    `SELECT * FROM service_intakes WHERE source_key = $1`,
    [input.sourceKey],
  );
  return { intake: existing.rows[0]!, created: false };
}

export async function getIntake(pool: Pool, intakeId: string): Promise<IntakeRow | null> {
  const res = await pool.query<IntakeRow>(`SELECT * FROM service_intakes WHERE intake_id = $1`, [
    intakeId,
  ]);
  return res.rows[0] ?? null;
}

export async function listIntakes(
  pool: Pool,
  filter: { status?: string; limit?: number } = {},
): Promise<IntakeRow[]> {
  const limit = Math.max(1, Math.min(500, filter.limit ?? 100));
  if (filter.status) {
    const res = await pool.query<IntakeRow>(
      `SELECT * FROM service_intakes WHERE status = $1 ORDER BY updated_at DESC LIMIT $2`,
      [filter.status, limit],
    );
    return res.rows;
  }
  const res = await pool.query<IntakeRow>(
    `SELECT * FROM service_intakes ORDER BY updated_at DESC LIMIT $1`,
    [limit],
  );
  return res.rows;
}

export async function transitionIntake(
  pool: Pool,
  intakeId: string,
  action: string,
  options: {
    questions?: readonly string[];
    answers?: Record<string, unknown>;
    waitKind?: 'CAPABILITY' | 'AUTH';
    blocker?: Record<string, unknown>;
    campaignId?: string;
    taskId?: string;
    reason?: string;
  } = {},
): Promise<IntakeRow> {
  return withTransaction(pool, async (client: PoolClient) => {
    const locked = await client.query<IntakeRow>(
      `SELECT * FROM service_intakes WHERE intake_id = $1 FOR UPDATE`,
      [intakeId],
    );
    const intake = locked.rows[0];
    if (!intake) throw new IntakeError('INTAKE_NOT_FOUND', 'intake not found', 404);

    if (action === 'recheck') {
      return recheckIntake(client, intake);
    }
    if (TERMINAL.has(intake.status)) {
      throw new IntakeError(
        'INTAKE_CLOSED',
        `an intake in ${intake.status} takes no further transitions`,
        409,
        { status: intake.status },
      );
    }

    switch (action) {
      case 'clarify': {
        const questions = (options.questions ?? []).filter((q) => q.trim().length > 0);
        if (questions.length === 0) {
          throw new IntakeError('INTAKE_QUESTIONS_MISSING', 'clarify needs at least one question', 400);
        }
        return update(client, intakeId, {
          status: 'NEEDS_INPUT',
          normalized: { ...intake.normalized_request, questions },
          bumpRevision: true,
        });
      }
      case 'answer': {
        if (intake.status !== 'NEEDS_INPUT') {
          throw new IntakeError('INTAKE_STATE_CONFLICT', 'only an intake awaiting input can be answered', 409);
        }
        const answers = options.answers ?? {};
        const { questions: _questions, ...rest } = intake.normalized_request;
        return update(client, intakeId, {
          status: 'RECEIVED',
          normalized: { ...rest, answers },
          bumpRevision: true,
        });
      }
      case 'waiting': {
        const kind = options.waitKind;
        if (kind !== 'CAPABILITY' && kind !== 'AUTH') {
          throw new IntakeError('INTAKE_WAIT_KIND_INVALID', 'waiting needs CAPABILITY or AUTH', 400);
        }
        if (intake.status === 'READY') {
          throw new IntakeError('INTAKE_STATE_CONFLICT', 'a ready intake cannot go back to waiting', 409);
        }
        return update(client, intakeId, {
          status: kind === 'CAPABILITY' ? 'WAITING_CAPABILITY' : 'WAITING_AUTH',
          blocker: options.blocker ?? { reason: 'declared waiting' },
        });
      }
      case 'cancel':
        return update(client, intakeId, {
          status: 'CANCELLED',
          blocker: { ...intake.blocker, cancelReason: options.reason ?? 'cancelled by owner' },
        });
      case 'bind': {
        const { campaignId, taskId } = options;
        if ((campaignId ? 1 : 0) + (taskId ? 1 : 0) !== 1) {
          throw new IntakeError(
            'INTAKE_BIND_AMBIGUOUS',
            'bind takes exactly one of campaignId or taskId',
            400,
          );
        }
        if (campaignId) {
          const campaign = await client.query<{ status: string }>(
            `SELECT status FROM campaigns WHERE campaign_id = $1`,
            [campaignId],
          );
          const status = campaign.rows[0]?.status;
          if (!status) throw new IntakeError('INTAKE_BIND_TARGET_MISSING', 'campaign not found', 400);
          if (status === 'COMPLETED' || status === 'CANCELLED') {
            throw new IntakeError(
              'INTAKE_BIND_TARGET_CLOSED',
              `cannot bind to a campaign in ${status}`,
              409,
            );
          }
        }
        if (taskId) {
          const task = await client.query<{ status: string }>(
            `SELECT status FROM tasks WHERE task_id = $1`,
            [taskId],
          );
          const status = task.rows[0]?.status;
          if (!status) throw new IntakeError('INTAKE_BIND_TARGET_MISSING', 'task not found', 400);
          if (status === 'CANCELLED' || status === 'COMPLETED') {
            throw new IntakeError('INTAKE_BIND_TARGET_CLOSED', `cannot bind to a task in ${status}`, 409);
          }
        }
        return update(client, intakeId, {
          status: 'BOUND',
          campaignId: campaignId ?? null,
          taskId: taskId ?? null,
          blocker: {},
        });
      }
      default:
        throw new IntakeError('INTAKE_ACTION_UNKNOWN', `unknown action ${action}`, 400);
    }
  });
}

async function update(
  client: PoolClient,
  intakeId: string,
  change: {
    status?: IntakeStatus;
    normalized?: Record<string, unknown>;
    blocker?: Record<string, unknown>;
    campaignId?: string | null;
    taskId?: string | null;
    bumpRevision?: boolean;
  },
): Promise<IntakeRow> {
  const res = await client.query<IntakeRow>(
    `UPDATE service_intakes
        SET status = COALESCE($2, status),
            normalized_request = COALESCE($3::jsonb, normalized_request),
            blocker = COALESCE($4::jsonb, blocker),
            campaign_id = COALESCE($5::uuid, campaign_id),
            task_id = COALESCE($6::uuid, task_id),
            requirement_rev = requirement_rev + CASE WHEN $7::boolean THEN 1 ELSE 0 END,
            version = version + 1,
            updated_at = NOW()
      WHERE intake_id = $1
      RETURNING *`,
    [
      intakeId,
      change.status ?? null,
      change.normalized ? JSON.stringify(change.normalized) : null,
      change.blocker ? JSON.stringify(change.blocker) : null,
      change.campaignId ?? null,
      change.taskId ?? null,
      change.bumpRevision === true,
    ],
  );
  return res.rows[0]!;
}

/**
 * Re-reads the bound work and reports what actually happened to it.
 *
 * Recheck never produces a new binding: a cancelled goal supersedes the intake, a
 * completed or failed task leaves the intake BOUND (the outcome lives on the task),
 * and an unbound intake is returned unchanged.
 */
async function recheckIntake(client: PoolClient, intake: IntakeRow): Promise<IntakeRow> {
  if (intake.campaign_id) {
    const campaign = await client.query<{ status: string }>(
      `SELECT status FROM campaigns WHERE campaign_id = $1`,
      [intake.campaign_id],
    );
    const status = campaign.rows[0]?.status;
    if (status === 'CANCELLED') {
      return update(client, intake.intake_id, {
        status: 'SUPERSEDED',
        blocker: { ...intake.blocker, recheck: 'the bound campaign was cancelled' },
      });
    }
    return intake;
  }
  if (intake.task_id) {
    const task = await client.query<{ status: string }>(
      `SELECT status FROM tasks WHERE task_id = $1`,
      [intake.task_id],
    );
    if (task.rows[0]?.status === 'CANCELLED') {
      return update(client, intake.intake_id, {
        status: 'SUPERSEDED',
        blocker: { ...intake.blocker, recheck: 'the bound task was cancelled' },
      });
    }
  }
  return intake;
}
