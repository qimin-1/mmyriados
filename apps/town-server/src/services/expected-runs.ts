/**
 * The duty list (V7.2 §06.4, D96).
 *
 * Schedule rows only say "next_run_at"; they cannot prove that an expected period was
 * missed, because a missed period produces no trigger row and no task. Expectations are
 * therefore enumerated from the campaign itself — its trigger spec and its own clock —
 * and reconciled against workflow runs by the period key.
 *
 * `syncExpectedRuns` is idempotent and bounded: it looks back a fixed window, enumerates
 * at most a few hundred occurrences per campaign, and only ever inserts or updates.
 */
import { nextCronRunAfter } from '@ai-town/kernel-core';
import type { Pool } from 'pg';
import { CampaignError } from './campaign-service.js';
import { startRun, type DispatchPort } from './workflow-runner.js';

const MAX_OCCURRENCES = 400;

export interface CampaignTrigger {
  readonly kind?: unknown;
  readonly expr?: unknown;
  readonly seconds?: unknown;
  readonly streamKey?: unknown;
}

export interface SyncExpectedOptions {
  readonly now?: Date;
  /** How far back to enumerate missed periods. Default 7 days. */
  readonly lookbackDays?: number;
  /** How far ahead to pre-create upcoming periods. Default 2 days. */
  readonly horizonDays?: number;
  readonly ownerTimezone?: string;
  readonly campaignId?: string;
}

export interface SyncExpectedResult {
  readonly campaigns: number;
  readonly inserted: number;
  readonly bound: number;
  readonly missed: number;
}

/** Occurrence timestamps for a trigger inside [from, to]. Deterministic; no wall clock read. */
export function occurrencesBetween(
  trigger: CampaignTrigger,
  from: Date,
  to: Date,
  timeZone: string,
): Date[] {
  const out: Date[] = [];
  if (trigger.kind === 'CRON' && typeof trigger.expr === 'string') {
    let cursor = new Date(from.getTime() - 1);
    while (out.length < MAX_OCCURRENCES) {
      let next: Date;
      try {
        next = nextCronRunAfter(trigger.expr, timeZone, cursor);
      } catch {
        return out;
      }
      if (next.getTime() > to.getTime()) break;
      out.push(next);
      cursor = next;
    }
    return out;
  }
  if (trigger.kind === 'INTERVAL') {
    const seconds = Number(trigger.seconds);
    if (!Number.isFinite(seconds) || seconds < 300) return out;
    const step = seconds * 1000;
    // Anchored on the Unix epoch grid, so the same interval yields the same period
    // keys no matter when or on which host the sweep runs.
    const anchor = Math.ceil(from.getTime() / step) * step;
    for (let at = anchor; at <= to.getTime() && out.length < MAX_OCCURRENCES; at += step) {
      out.push(new Date(at));
    }
  }
  return out;
}

export async function syncExpectedRuns(
  pool: Pool,
  options: SyncExpectedOptions = {},
): Promise<SyncExpectedResult> {
  const now = options.now ?? new Date();
  const lookback = new Date(now.getTime() - (options.lookbackDays ?? 7) * 86_400_000);
  const horizon = new Date(now.getTime() + (options.horizonDays ?? 2) * 86_400_000);
  const timeZone = options.ownerTimezone ?? 'Asia/Shanghai';

  const campaignFilter = options.campaignId ? 'AND campaign_id = $1' : '';
  const params: unknown[] = options.campaignId ? [options.campaignId] : [];
  const campaigns = await pool.query<{
    campaign_id: string;
    trigger_spec: CampaignTrigger;
  }>(
    `SELECT campaign_id, trigger_spec FROM campaigns
      WHERE status = 'ACTIVE' ${campaignFilter}`,
    params,
  );

  let inserted = 0;
  let bound = 0;
  let missed = 0;
  for (const campaign of campaigns.rows) {
    const trigger = campaign.trigger_spec ?? {};
    if (trigger.kind !== 'CRON' && trigger.kind !== 'INTERVAL') continue;
    const streamKey =
      typeof trigger.streamKey === 'string' && trigger.streamKey.length > 0
        ? trigger.streamKey.slice(0, 64)
        : 'default';
    const occurrences = occurrencesBetween(trigger, lookback, horizon, timeZone);
    for (const dueAt of occurrences) {
      const periodKey = dueAt.toISOString();
      const created = await pool.query<{ expected_id: string }>(
        `INSERT INTO expected_runs (campaign_id, stream_key, period_key, due_at)
         VALUES ($1, $2, $3, $4)
         ON CONFLICT (campaign_id, stream_key, period_key) DO NOTHING
         RETURNING expected_id`,
        [campaign.campaign_id, streamKey, periodKey, dueAt],
      );
      if ((created.rowCount ?? 0) > 0) inserted += 1;

      const run = await pool.query<{ run_id: string; status: string }>(
        `SELECT run_id, status FROM workflow_runs
          WHERE campaign_id = $1 AND period_key = $2
          ORDER BY started_at DESC LIMIT 1`,
        [campaign.campaign_id, periodKey],
      );
      const linked = run.rows[0];
      const target = linked
        ? {
            // The expected row only says what happened to the period; the run carries
            // the detailed outcome. A failed run stays BOUND rather than pretending
            // the period completed.
            status:
              linked.status === 'SUCCEEDED'
                ? 'COMPLETED'
                : linked.status === 'CANCELLED'
                  ? 'SKIPPED'
                  : 'BOUND',
            runId: linked.run_id,
          }
        : dueAt.getTime() < now.getTime()
          ? { status: 'MISSED', runId: null }
          : { status: 'PENDING', runId: null };

      const updated = await pool.query(
        `UPDATE expected_runs
            SET status = $4, run_id = $5, updated_at = NOW()
          WHERE campaign_id = $1 AND stream_key = $2 AND period_key = $3
            AND (status IS DISTINCT FROM $4 OR run_id IS DISTINCT FROM $5)`,
        [campaign.campaign_id, streamKey, periodKey, target.status, target.runId],
      );
      if (target.status === 'BOUND') bound += 1;
      if (target.status === 'MISSED' && (updated.rowCount ?? 0) > 0) missed += 1;
    }
  }
  return { campaigns: campaigns.rowCount ?? 0, inserted, bound, missed };
}

export async function listExpectedRuns(
  pool: Pool,
  filter: { status?: string; campaignId?: string; limit?: number } = {},
): Promise<Array<Record<string, unknown>>> {
  const clauses: string[] = [];
  const values: unknown[] = [];
  if (filter.status) {
    values.push(filter.status);
    clauses.push(`status = $${values.length}`);
  }
  if (filter.campaignId) {
    values.push(filter.campaignId);
    clauses.push(`campaign_id = $${values.length}`);
  }
  const where = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
  values.push(Math.max(1, Math.min(500, filter.limit ?? 100)));
  const res = await pool.query(
    `SELECT expected_id, campaign_id, stream_key, period_key, due_at, status, run_id, updated_at
       FROM expected_runs ${where}
      ORDER BY due_at DESC LIMIT $${values.length}`,
    values,
  );
  return res.rows;
}

/**
 * Starts a run for one expected period. Refuses a period that already has a run:
 * "recover" is for gaps, not a second execution of the same period.
 */
export async function recoverExpectedRun(
  deps: { pool: Pool; dispatch: DispatchPort; publishVisual?: (type: string, payload: Record<string, unknown>) => void },
  expectedId: string,
  now = new Date(),
): Promise<{ runId: string; created: boolean; periodKey: string }> {
  const expected = await deps.pool.query<{
    expected_id: string;
    campaign_id: string;
    period_key: string;
    due_at: Date;
    status: string;
    run_id: string | null;
  }>(
    `SELECT expected_id, campaign_id, period_key, due_at, status, run_id
       FROM expected_runs WHERE expected_id = $1`,
    [expectedId],
  );
  const row = expected.rows[0];
  if (!row) throw new CampaignError('EXPECTED_NOT_FOUND', 'expected run not found', 404);
  if (row.run_id) {
    throw new CampaignError('EXPECTED_ALREADY_BOUND', 'this period already has a run', 409, {
      runId: row.run_id,
    });
  }
  if (row.status === 'SKIPPED') {
    throw new CampaignError('EXPECTED_SKIPPED', 'a skipped period is not recovered by this action', 409);
  }

  const started = await startRun(deps, {
    campaignId: row.campaign_id,
    triggerSource: 'RECOVERY',
    triggerKey: `campaign:${row.campaign_id}:recovery:${row.period_key}`,
    periodKey: row.period_key,
    now,
  });
  /*
   * A queued answer means the campaign's overlap policy parked this attempt behind a
   * run for a different period. Binding the expectation to that run would claim the
   * missed period was handled; it was not.
   */
  if (!started.created && started.queued) {
    throw new CampaignError(
      'EXPECTED_QUEUED',
      'another run of this campaign is in progress; recover this period after it finishes',
      409,
      { runId: started.runId },
    );
  }
  const updated = await deps.pool.query(
    `UPDATE expected_runs
        SET status = 'BOUND', run_id = $2, updated_at = NOW()
      WHERE expected_id = $1`,
    [expectedId, started.runId],
  );
  if (updated.rowCount !== 1) {
    throw new CampaignError('EXPECTED_UPDATE_LOST', 'the expected row disappeared during recovery', 409);
  }
  return { runId: started.runId, created: started.created, periodKey: row.period_key };
}
