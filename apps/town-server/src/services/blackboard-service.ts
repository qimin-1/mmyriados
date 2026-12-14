/**
 * Campaign blackboard with retained versions (V7.2 §04.2, D14).
 *
 * Facts and opinions share the board but never the same key; every write records its
 * source, author and visibility, and a stale writer gets the current version back
 * instead of overwriting it. §04.2 asks that a conflict keep both versions for merging —
 * the history table is where the previous version already is.
 */
import { withTransaction } from '@ai-town/kernel-core';
import type { Pool, PoolClient } from 'pg';

export type BlackboardVisibility = 'CAMPAIGN' | 'MINISTRY' | 'PRIVATE';
export type BlackboardKind = 'FACT' | 'OPINION';

export interface BlackboardEntry {
  blackboard_id: string;
  campaign_id: string;
  entry_key: string;
  author_agent_id: string;
  content_json: Record<string, unknown>;
  source_ref: Record<string, unknown>;
  visibility: BlackboardVisibility;
  kind: BlackboardKind;
  version_num: number;
  updated_at: Date;
}

export class BlackboardError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly status = 409,
    readonly detail?: unknown,
  ) {
    super(message);
  }
}

const ENTRY_KEY = /^[A-Za-z0-9_.:-]{1,128}$/;

export async function listBlackboard(pool: Pool, campaignId: string): Promise<BlackboardEntry[]> {
  const res = await pool.query<BlackboardEntry>(
    `SELECT * FROM campaign_blackboards WHERE campaign_id = $1 ORDER BY entry_key ASC`,
    [campaignId],
  );
  return res.rows;
}

export async function blackboardHistory(
  pool: Pool,
  campaignId: string,
  entryKey: string,
): Promise<Array<Record<string, unknown>>> {
  const res = await pool.query(
    `SELECT h.version_num, h.author_agent_id, h.content_json, h.source_ref,
            h.visibility, h.kind, h.recorded_at
       FROM campaign_blackboard_history h
      WHERE h.campaign_id = $1 AND h.entry_key = $2
      ORDER BY h.version_num DESC`,
    [campaignId, entryKey],
  );
  return res.rows;
}

export interface UpsertBlackboardInput {
  readonly authorAgentId: string;
  readonly content: Record<string, unknown>;
  readonly sourceRef?: Record<string, unknown>;
  readonly visibility?: BlackboardVisibility;
  readonly kind?: BlackboardKind;
  /** When supplied, a different current version is returned as a conflict. */
  readonly expectedVersion?: number;
}

export type UpsertResult =
  | { readonly ok: true; readonly entry: BlackboardEntry; readonly created: boolean }
  | { readonly ok: false; readonly conflict: true; readonly current: BlackboardEntry };

export async function upsertBlackboardEntry(
  pool: Pool,
  campaignId: string,
  entryKey: string,
  input: UpsertBlackboardInput,
): Promise<UpsertResult> {
  if (!ENTRY_KEY.test(entryKey)) {
    throw new BlackboardError('BLACKBOARD_KEY_INVALID', 'bad entry key', 400);
  }
  const visibility = input.visibility ?? 'CAMPAIGN';
  const kind = input.kind ?? 'FACT';
  return withTransaction(pool, async (client: PoolClient) => {
    const campaign = await client.query<{ campaign_id: string }>(
      `SELECT campaign_id FROM campaigns WHERE campaign_id = $1`,
      [campaignId],
    );
    if (campaign.rowCount === 0) {
      throw new BlackboardError('BLACKBOARD_CAMPAIGN_MISSING', 'campaign not found', 404);
    }
    const existing = await client.query<BlackboardEntry>(
      `SELECT * FROM campaign_blackboards
        WHERE campaign_id = $1 AND entry_key = $2
        FOR UPDATE`,
      [campaignId, entryKey],
    );
    const current = existing.rows[0];
    if (current) {
      if (input.expectedVersion !== undefined && input.expectedVersion !== current.version_num) {
        // No write: the caller merges against `current`, and the old value stays in history.
        return { ok: false as const, conflict: true as const, current };
      }
      const nextVersion = current.version_num + 1;
      const updated = await client.query<BlackboardEntry>(
        `UPDATE campaign_blackboards
            SET author_agent_id = $3, content_json = $4::jsonb, source_ref = $5::jsonb,
                visibility = $6, kind = $7, version_num = $8, updated_at = NOW()
          WHERE campaign_id = $1 AND entry_key = $2
          RETURNING *`,
        [
          campaignId,
          entryKey,
          input.authorAgentId,
          JSON.stringify(input.content),
          JSON.stringify(input.sourceRef ?? {}),
          visibility,
          kind,
          nextVersion,
        ],
      );
      await recordHistory(client, updated.rows[0]!);
      return { ok: true as const, entry: updated.rows[0]!, created: false };
    }
    const inserted = await client.query<BlackboardEntry>(
      `INSERT INTO campaign_blackboards
         (campaign_id, entry_key, author_agent_id, content_json, source_ref, visibility, kind)
       VALUES ($1, $2, $3, $4::jsonb, $5::jsonb, $6, $7)
       RETURNING *`,
      [
        campaignId,
        entryKey,
        input.authorAgentId,
        JSON.stringify(input.content),
        JSON.stringify(input.sourceRef ?? {}),
        visibility,
        kind,
      ],
    );
    await recordHistory(client, inserted.rows[0]!);
    return { ok: true as const, entry: inserted.rows[0]!, created: true };
  });
}

async function recordHistory(client: PoolClient, entry: BlackboardEntry): Promise<void> {
  await client.query(
    `INSERT INTO campaign_blackboard_history
       (blackboard_id, campaign_id, entry_key, version_num, author_agent_id,
        content_json, source_ref, visibility, kind)
     VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7::jsonb, $8, $9)`,
    [
      entry.blackboard_id,
      entry.campaign_id,
      entry.entry_key,
      entry.version_num,
      entry.author_agent_id,
      JSON.stringify(entry.content_json),
      JSON.stringify(entry.source_ref),
      entry.visibility,
      entry.kind,
    ],
  );
}
