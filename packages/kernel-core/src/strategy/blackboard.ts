import type { PgQueryable } from '../fsm/state-machine.js';

export interface BlackboardEntryRecord {
  readonly blackboardId: string;
  readonly campaignId: string;
  readonly entryKey: string;
  readonly authorAgentId: string;
  readonly content: Record<string, unknown>;
  readonly versionNum: number;
  readonly updatedAt: Date;
}

export interface UpsertBlackboardEntryInput {
  readonly campaignId: string;
  readonly entryKey: string;
  readonly authorAgentId: string;
  readonly content: Record<string, unknown>;
}

interface BlackboardRow {
  blackboard_id: string;
  campaign_id: string;
  entry_key: string;
  author_agent_id: string;
  content_json: Record<string, unknown>;
  version_num: number;
  updated_at: Date | string;
}

function mapBlackboardRow(row: BlackboardRow): BlackboardEntryRecord {
  return {
    blackboardId: row.blackboard_id,
    campaignId: row.campaign_id,
    entryKey: row.entry_key,
    authorAgentId: row.author_agent_id,
    content: row.content_json ?? {},
    versionNum: Number(row.version_num),
    updatedAt: row.updated_at instanceof Date ? row.updated_at : new Date(row.updated_at),
  };
}

/**
 * Shared campaign blackboard service for zero-distortion cross-zone fact sharing.
 */
export class CampaignBlackboardService {
  async upsertEntry(
    client: PgQueryable,
    input: UpsertBlackboardEntryInput,
  ): Promise<BlackboardEntryRecord> {
    const res = await client.query<BlackboardRow>(
      `INSERT INTO campaign_blackboards (
         campaign_id, entry_key, author_agent_id, content_json, version_num, updated_at
       ) VALUES ($1, $2, $3, $4::jsonb, 1, NOW())
       ON CONFLICT (campaign_id, entry_key) DO UPDATE
       SET author_agent_id = EXCLUDED.author_agent_id,
           content_json = EXCLUDED.content_json,
           version_num = campaign_blackboards.version_num + 1,
           updated_at = NOW()
       RETURNING *`,
      [
        input.campaignId,
        input.entryKey,
        input.authorAgentId,
        JSON.stringify(input.content),
      ],
    );
    return mapBlackboardRow(res.rows[0]!);
  }

  async readBoard(
    client: PgQueryable,
    campaignId: string,
  ): Promise<BlackboardEntryRecord[]> {
    const res = await client.query<BlackboardRow>(
      `SELECT * FROM campaign_blackboards
       WHERE campaign_id = $1
       ORDER BY updated_at DESC, entry_key ASC`,
      [campaignId],
    );
    return res.rows.map(mapBlackboardRow);
  }

  async getEntry(
    client: PgQueryable,
    campaignId: string,
    entryKey: string,
  ): Promise<BlackboardEntryRecord | null> {
    const res = await client.query<BlackboardRow>(
      `SELECT * FROM campaign_blackboards
       WHERE campaign_id = $1 AND entry_key = $2`,
      [campaignId, entryKey],
    );
    return res.rows[0] ? mapBlackboardRow(res.rows[0]) : null;
  }

  async deleteEntry(
    client: PgQueryable,
    campaignId: string,
    entryKey: string,
  ): Promise<boolean> {
    const res = await client.query(
      `DELETE FROM campaign_blackboards WHERE campaign_id = $1 AND entry_key = $2`,
      [campaignId, entryKey],
    );
    return (res.rowCount ?? 0) > 0;
  }
}
