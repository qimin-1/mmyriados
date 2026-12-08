import {
  cfg,
  onRuntimeConfigChange,
} from '@ai-town/shared-types';
import type { PgQueryable } from '../fsm/state-machine.js';

export let WAR_ROOM_MAX_ROUNDS = cfg('council.war_room_max_rounds');

export type WarRoomStatus = 'OPEN' | 'RESOLVED' | 'ABORTED';

export interface WarRoomRoundEntry {
  readonly roundNumber: number;
  readonly pioneerView: string;
  readonly pragmatistView: string;
  readonly criticView: string;
  readonly synthesis?: string;
  readonly tokensUsed: number;
  readonly recordedAt: string;
}

export interface OpenWarRoomInput {
  readonly campaignId?: string | null;
  readonly convenerAgentId: string;
  readonly participantIds: readonly string[];
  readonly topic: string;
}

export interface AppendRoundInput {
  readonly pioneerView: string;
  readonly pragmatistView: string;
  readonly criticView: string;
  readonly synthesis?: string;
  readonly tokensUsed?: number;
  readonly maxRounds?: number;
}

export interface WarRoomSessionRecord {
  readonly warRoomId: string;
  readonly campaignId: string | null;
  readonly convenerAgentId: string;
  readonly participantIds: readonly string[];
  readonly topic: string;
  readonly rounds: readonly WarRoomRoundEntry[];
  readonly finalResolution: Record<string, unknown> | null;
  readonly status: WarRoomStatus;
  readonly tokensUsed: number;
  readonly createdAt: Date;
  readonly closedAt: Date | null;
}

export class WarRoomMaxRoundsError extends Error {
  constructor(
    public readonly currentRounds: number,
    public readonly maxRounds: number = WAR_ROOM_MAX_ROUNDS,
  ) {
    super(`War room round cap exceeded: ${currentRounds}/${maxRounds} rounds already completed`);
    this.name = 'WarRoomMaxRoundsError';
  }
}

interface WarRoomRow {
  war_room_id: string;
  campaign_id: string | null;
  convener_agent_id: string;
  participant_ids: string[];
  topic: string;
  rounds_json: WarRoomRoundEntry[] | null;
  final_resolution: Record<string, unknown> | null;
  status: WarRoomStatus;
  tokens_used: number;
  created_at: Date | string;
  closed_at: Date | string | null;
}

function toDate(val: Date | string): Date {
  return val instanceof Date ? val : new Date(val);
}

function mapWarRoomRow(row: WarRoomRow): WarRoomSessionRecord {
  return {
    warRoomId: row.war_room_id,
    campaignId: row.campaign_id,
    convenerAgentId: row.convener_agent_id,
    participantIds: row.participant_ids ?? [],
    topic: row.topic,
    rounds: Array.isArray(row.rounds_json) ? row.rounds_json : [],
    finalResolution: row.final_resolution,
    status: row.status,
    tokensUsed: Number(row.tokens_used),
    createdAt: toDate(row.created_at),
    closedAt: row.closed_at ? toDate(row.closed_at) : null,
  };
}

/**
 * Pure guard enforcing the 3-round war room cap (`council.war_room_max_rounds = 3`).
 */
export function assertCanAppendWarRoomRound(
  currentRoundsCount: number,
  maxRounds: number = WAR_ROOM_MAX_ROUNDS,
): void {
  if (currentRoundsCount >= maxRounds) {
    throw new WarRoomMaxRoundsError(currentRoundsCount, maxRounds);
  }
}

/**
 * Roundtable war-room service persisting multi-manager debates capped at `maxRounds = 3`.
 */
export class WarRoomService {
  async openWarRoom(
    client: PgQueryable,
    input: OpenWarRoomInput,
  ): Promise<WarRoomSessionRecord> {
    if (input.participantIds.length < 2 || input.participantIds.length > 4) {
      throw new Error(
        `War room requires 2 to 4 participants, received ${input.participantIds.length}`,
      );
    }

    const res = await client.query<WarRoomRow>(
      `INSERT INTO war_room_sessions (
         campaign_id, convener_agent_id, participant_ids, topic, rounds_json, status
       ) VALUES ($1, $2, $3, $4, '[]'::jsonb, 'OPEN')
       RETURNING *`,
      [
        input.campaignId ?? null,
        input.convenerAgentId,
        [...input.participantIds],
        input.topic,
      ],
    );
    return mapWarRoomRow(res.rows[0]!);
  }

  async appendRound(
    client: PgQueryable,
    warRoomId: string,
    input: AppendRoundInput,
  ): Promise<WarRoomSessionRecord> {
    const maxRounds = input.maxRounds ?? WAR_ROOM_MAX_ROUNDS;
    const existingRes = await client.query<WarRoomRow>(
      `SELECT * FROM war_room_sessions WHERE war_room_id = $1 FOR UPDATE`,
      [warRoomId],
    );
    const existing = existingRes.rows[0];
    if (!existing) {
      throw new Error(`War room session not found: ${warRoomId}`);
    }
    if (existing.status !== 'OPEN') {
      throw new Error(`War room session ${warRoomId} is ${existing.status}, cannot append round`);
    }

    const rounds = Array.isArray(existing.rounds_json) ? [...existing.rounds_json] : [];
    assertCanAppendWarRoomRound(rounds.length, maxRounds);

    const addedTokens = Math.max(0, Math.trunc(input.tokensUsed ?? 0));
    const entry: WarRoomRoundEntry = {
      roundNumber: rounds.length + 1,
      pioneerView: input.pioneerView,
      pragmatistView: input.pragmatistView,
      criticView: input.criticView,
      synthesis: input.synthesis,
      tokensUsed: addedTokens,
      recordedAt: new Date().toISOString(),
    };
    rounds.push(entry);

    const updated = await client.query<WarRoomRow>(
      `UPDATE war_room_sessions
       SET rounds_json = $2::jsonb,
           tokens_used = tokens_used + $3
       WHERE war_room_id = $1
       RETURNING *`,
      [warRoomId, JSON.stringify(rounds), addedTokens],
    );
    return mapWarRoomRow(updated.rows[0]!);
  }

  async resolveWarRoom(
    client: PgQueryable,
    warRoomId: string,
    finalResolution: Record<string, unknown>,
    status: 'RESOLVED' | 'ABORTED' = 'RESOLVED',
  ): Promise<WarRoomSessionRecord> {
    const res = await client.query<WarRoomRow>(
      `UPDATE war_room_sessions
       SET final_resolution = $2::jsonb,
           status = $3,
           closed_at = NOW()
       WHERE war_room_id = $1
       RETURNING *`,
      [warRoomId, JSON.stringify(finalResolution), status],
    );
    const row = res.rows[0];
    if (!row) {
      throw new Error(`War room session not found: ${warRoomId}`);
    }
    return mapWarRoomRow(row);
  }

  async getWarRoom(
    client: PgQueryable,
    warRoomId: string,
  ): Promise<WarRoomSessionRecord | null> {
    const res = await client.query<WarRoomRow>(
      `SELECT * FROM war_room_sessions WHERE war_room_id = $1`,
      [warRoomId],
    );
    return res.rows[0] ? mapWarRoomRow(res.rows[0]) : null;
  }
}

/**
 * Keeps the exported values in step with `system_configs`.
 *
 * They are captured at import time because callers use them as values,
 * so a snapshot published later has to write them again.
 */
function refreshFromRuntimeConfig(): void {
  WAR_ROOM_MAX_ROUNDS = cfg('council.war_room_max_rounds');
}
onRuntimeConfigChange(refreshFromRuntimeConfig);
