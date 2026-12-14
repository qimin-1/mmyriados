import type { PgQueryable } from '../fsm/state-machine.js';

export type HorizonScopeType = 'GLOBAL_TOWN' | 'MINISTRY' | 'ZONE';
export type H2BranchKind = 'success' | 'blocked';

export interface RollHorizonsInput {
  readonly scopeType: HorizonScopeType;
  readonly scopeId: string;
  readonly ownerAgentId: string;
  readonly h1Current?: Record<string, unknown>;
  readonly h2NextReady?: Record<string, unknown>;
  readonly h3LongTerm?: Record<string, unknown>;
  readonly lastScoutBrief?: string | null;
}

export interface StrategicHorizonRecord {
  readonly horizonId: string;
  readonly scopeType: HorizonScopeType;
  readonly scopeId: string;
  readonly ownerAgentId: string;
  readonly h1Current: Record<string, unknown>;
  readonly h2NextReady: Record<string, unknown>;
  readonly h3LongTerm: Record<string, unknown>;
  readonly lastScoutBrief: string | null;
  readonly rollCount: number;
  readonly updatedAt: Date;
}

export interface PromoteH2Result {
  readonly previousH1: Record<string, unknown>;
  readonly promotedH1: Record<string, unknown>;
  readonly branchUsed: H2BranchKind;
  readonly horizon: StrategicHorizonRecord;
}

interface HorizonRow {
  horizon_id: string;
  scope_type: HorizonScopeType;
  scope_id: string;
  owner_agent_id: string;
  h1_current_json: Record<string, unknown>;
  h2_next_ready_json: Record<string, unknown>;
  h3_long_term_json: Record<string, unknown>;
  last_scout_brief: string | null;
  roll_count: number;
  updated_at: Date | string;
}

function mapHorizonRow(row: HorizonRow): StrategicHorizonRecord {
  return {
    horizonId: row.horizon_id,
    scopeType: row.scope_type,
    scopeId: row.scope_id,
    ownerAgentId: row.owner_agent_id,
    h1Current: row.h1_current_json ?? {},
    h2NextReady: row.h2_next_ready_json ?? {},
    h3LongTerm: row.h3_long_term_json ?? {},
    lastScoutBrief: row.last_scout_brief,
    rollCount: Number(row.roll_count),
    updatedAt: row.updated_at instanceof Date ? row.updated_at : new Date(row.updated_at),
  };
}

function isPlainRecord(val: unknown): val is Record<string, unknown> {
  return typeof val === 'object' && val !== null && !Array.isArray(val);
}

/**
 * Three-horizon rolling strategy service (H1 active / H2 pre-staged dual-branch / H3 long-term).
 */
export class StrategicHorizonService {
  async rollHorizons(
    client: PgQueryable,
    input: RollHorizonsInput,
  ): Promise<StrategicHorizonRecord> {
    const res = await client.query<HorizonRow>(
      `INSERT INTO strategic_horizons (
         scope_type, scope_id, owner_agent_id,
         h1_current_json, h2_next_ready_json, h3_long_term_json,
         last_scout_brief, roll_count, updated_at
       ) VALUES ($1, $2, $3, $4::jsonb, $5::jsonb, $6::jsonb, $7, 1, NOW())
       ON CONFLICT (scope_type, scope_id) DO UPDATE
       SET owner_agent_id = EXCLUDED.owner_agent_id,
           h1_current_json = COALESCE($8::jsonb, strategic_horizons.h1_current_json),
           h2_next_ready_json = COALESCE($9::jsonb, strategic_horizons.h2_next_ready_json),
           h3_long_term_json = COALESCE($10::jsonb, strategic_horizons.h3_long_term_json),
           last_scout_brief = COALESCE($7, strategic_horizons.last_scout_brief),
           roll_count = strategic_horizons.roll_count + 1,
           updated_at = NOW()
       RETURNING *`,
      [
        input.scopeType,
        input.scopeId,
        input.ownerAgentId,
        JSON.stringify(input.h1Current ?? {}),
        JSON.stringify(input.h2NextReady ?? {}),
        JSON.stringify(input.h3LongTerm ?? {}),
        input.lastScoutBrief ?? null,
        input.h1Current ? JSON.stringify(input.h1Current) : null,
        input.h2NextReady ? JSON.stringify(input.h2NextReady) : null,
        input.h3LongTerm ? JSON.stringify(input.h3LongTerm) : null,
      ],
    );
    return mapHorizonRow(res.rows[0]!);
  }

  /**
   * Zero-wait promotion of H2 (`success` or `blocked` contingency branch) into H1 when H1 closes.
   */
  async promoteH2ToH1(
    client: PgQueryable,
    scopeType: HorizonScopeType,
    scopeId: string,
    branch: H2BranchKind = 'success',
    nextH2?: Record<string, unknown>,
  ): Promise<PromoteH2Result> {
    const existingRes = await client.query<HorizonRow>(
      `SELECT * FROM strategic_horizons
       WHERE scope_type = $1 AND scope_id = $2
       FOR UPDATE`,
      [scopeType, scopeId],
    );
    const existingRow = existingRes.rows[0];
    if (!existingRow) {
      throw new Error(`Strategic horizon not found for ${scopeType}:${scopeId}`);
    }

    const previousH1 = existingRow.h1_current_json ?? {};
    const currentH2 = existingRow.h2_next_ready_json ?? {};

    let promotedH1: Record<string, unknown>;
    if (branch === 'success' && isPlainRecord(currentH2.successBranch)) {
      promotedH1 = currentH2.successBranch;
    } else if (branch === 'blocked' && isPlainRecord(currentH2.blockedBranch)) {
      promotedH1 = currentH2.blockedBranch;
    } else {
      promotedH1 = currentH2;
    }

    const updatedRes = await client.query<HorizonRow>(
      `UPDATE strategic_horizons
       SET h1_current_json = $3::jsonb,
           h2_next_ready_json = $4::jsonb,
           roll_count = roll_count + 1,
           updated_at = NOW()
       WHERE scope_type = $1 AND scope_id = $2
       RETURNING *`,
      [
        scopeType,
        scopeId,
        JSON.stringify(promotedH1),
        JSON.stringify(nextH2 ?? {}),
      ],
    );

    return {
      previousH1,
      promotedH1,
      branchUsed: branch,
      horizon: mapHorizonRow(updatedRes.rows[0]!),
    };
  }

  /**
   * Every scope's horizon, newest first.
   *
   * The console's 三视野 screen spans all scopes at once and has no scope to pick
   * before it can render, so it reads the whole table. `getHorizons` stays for
   * callers that already know the scope.
   */
  async listHorizons(
    client: PgQueryable,
    limit = 200,
  ): Promise<StrategicHorizonRecord[]> {
    const capped = Math.max(1, Math.min(1000, Math.trunc(limit)));
    const res = await client.query<HorizonRow>(
      `SELECT * FROM strategic_horizons ORDER BY updated_at DESC LIMIT $1`,
      [capped],
    );
    return res.rows.map(mapHorizonRow);
  }

  async getHorizons(
    client: PgQueryable,
    scopeType: HorizonScopeType,
    scopeId: string,
  ): Promise<StrategicHorizonRecord | null> {
    const res = await client.query<HorizonRow>(
      `SELECT * FROM strategic_horizons WHERE scope_type = $1 AND scope_id = $2`,
      [scopeType, scopeId],
    );
    return res.rows[0] ? mapHorizonRow(res.rows[0]) : null;
  }
}
