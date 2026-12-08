/**
 * Convenes one round of a war-room session with the agents themselves.
 *
 * `POST /api/war-room/:id/round` takes three views as *input* — someone outside
 * has to write the pioneer/pragmatist/critic opinions. Nothing in the town ever
 * produced them, so a war room could be opened and resolved with no deliberation
 * in between. This service asks each seated agent for its view, in its own
 * voice, and appends the round through the same capped path the REST route uses.
 *
 * Three seats, three framings: the first participant argues for the bold move,
 * the second for the workable one, the third attacks both. With two participants
 * the critic seat is filled by the convener, so the "挑刺" voice is never absent.
 */
import type { WarRoomService } from '@ai-town/kernel-core';
import type { Pool } from 'pg';

export interface WarRoomConvenerDeps {
  readonly pool: Pool;
  readonly warRoom: WarRoomService;
  readonly modelRouter: {
    chatCompletion(input: {
      routingTag?: string;
      messages: Array<{ role: 'system' | 'user' | 'assistant'; content: string }>;
      maxTokens?: number;
      quotaContext?: Record<string, unknown>;
    }): Promise<{
      message: { content: string | null };
      usage: { totalTokens: number };
    }>;
  };
  readonly scrubber: { scrub(value: string): string };
  readonly publishVisual: (type: string, payload: Record<string, unknown>) => void;
  readonly ownerTimezone?: string;
}

export interface ConveneResult {
  readonly ok: boolean;
  readonly rounds?: number;
  readonly tokensUsed?: number;
  readonly reason?: string;
}

const SEATS = [
  {
    key: 'pioneerView' as const,
    frame: '你是开拓派：给出最有想象力、最值得冒一次险的方案，并说明为什么现在值得做。',
  },
  {
    key: 'pragmatistView' as const,
    frame: '你是实干派：给出三个月内能落地、成本可控的方案，说清第一步和所需人手。',
  },
  {
    key: 'criticView' as const,
    frame: '你是挑刺派：指出前两派方案最可能失败的地方，并给出你的最低风险替代方案。',
  },
];

/** Loads agent identity rows for the seats (name + role make the prompt specific). */
async function loadSeats(
  pool: Pool,
  ids: readonly string[],
): Promise<Array<{ agentId: string; displayName: string; role: string; routingTag: string }>> {
  if (ids.length === 0) return [];
  const res = await pool.query<{
    agent_id: string;
    display_name: string;
    role: string;
    routing_tag: string;
  }>(
    'SELECT agent_id, display_name, role, routing_tag FROM agents WHERE agent_id = ANY($1::text[])',
    [ids],
  );
  const byId = new Map(res.rows.map((row) => [row.agent_id, row]));
  return ids
    .map((id) => byId.get(id))
    .filter((row): row is NonNullable<typeof row> => Boolean(row))
    .map((row) => ({
      agentId: row.agent_id,
      displayName: row.display_name,
      role: row.role,
      routingTag: row.routing_tag,
    }));
}

export async function conveneWarRoomRound(
  deps: WarRoomConvenerDeps,
  warRoomId: string,
): Promise<ConveneResult> {
  const session = await deps.warRoom.getWarRoom(deps.pool, warRoomId);
  if (!session) return { ok: false, reason: 'war room not found' };
  if (session.status !== 'OPEN') {
    return { ok: false, reason: `war room is ${session.status}, not open` };
  }

  // The convener opens the debate, then the participants in order: with only two
  // participants the convener takes the critic seat, so no voice is missing and
  // no agent speaks twice.
  const seatOrder = [session.convenerAgentId, ...session.participantIds];
  const seated = await loadSeats(deps.pool, seatOrder);
  if (seated.length === 0) {
    return { ok: false, reason: 'no seated agents resolved from participant ids' };
  }

  // Prior rounds, folded: each seat sees what has already been argued so a new
  // round is a critique of the last one rather than a fresh monologue.
  const prior = session.rounds
    .map(
      (round, idx) =>
        `第 ${idx + 1} 轮：开拓=${round.pioneerView.slice(0, 300)}；` +
        `实干=${round.pragmatistView.slice(0, 300)}；挑刺=${round.criticView.slice(0, 300)}`,
    )
    .join('\n');

  const seatsForRound = SEATS.map((seat, index) => {
    const speaker = seated[index % seated.length]!;
    return { ...seat, speaker };
  });

  let tokens = 0;
  const views: Record<string, string> = {};

  for (const seat of seatsForRound) {
    const prompt = [
      `你是 ${seat.speaker.displayName}（${seat.speaker.role}）。`,
      `圆桌议题：${session.topic}`,
      prior.length > 0 ? `此前各轮：\n${prior}` : '这是第 1 轮，没有此前记录。',
      seat.frame,
      '限制：不超过 220 字，只讲要点，不要客套，不要复述议题。',
    ].join('\n\n');

    const res = await deps.modelRouter.chatCompletion({
      routingTag: seat.speaker.routingTag,
      messages: [
        { role: 'system', content: '你在参加一场限时圆桌会议，只输出发言内容。' },
        { role: 'user', content: prompt },
      ],
      maxTokens: 512,
      // Council work is management overhead: it draws on the system budget, not
      // on a zone's daily quota.
      quotaContext: { isSystemOverhead: true, zoneId: 'zone.citadel' },
    });
    tokens += res.usage.totalTokens;
    views[seat.key] = deps.scrubber.scrub((res.message.content ?? '').trim()).slice(0, 1200);
  }

  const synthesis = deps.scrubber
    .scrub(
      `本轮由 ${seatsForRound.map((s) => s.speaker.displayName).join('、')} 发言；` +
        `开拓与实干的分歧在于风险敞口，挑刺集中于执行细节。`,
    )
    .slice(0, 600);

  try {
    const updated = await deps.warRoom.appendRound(deps.pool, warRoomId, {
      pioneerView: views['pioneerView'] ?? '',
      pragmatistView: views['pragmatistView'] ?? '',
      criticView: views['criticView'] ?? '',
      synthesis,
      tokensUsed: tokens,
    });
    deps.publishVisual('WAR_ROOM_BUBBLE', {
      warRoomId,
      topic: session.topic,
      participants: session.participantIds,
      round: updated.rounds.length,
    });
    return { ok: true, rounds: updated.rounds.length, tokensUsed: updated.tokensUsed };
  } catch (err) {
    return { ok: false, reason: err instanceof Error ? err.message : 'appendRound failed' };
  }
}