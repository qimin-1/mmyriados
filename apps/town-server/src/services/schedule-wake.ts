/**
 * Schedule outcome bookkeeping and scheduled-wake execution.
 *
 * The dispatcher needs two callbacks the executor does not own:
 *   * run one scheduled wakeup and report whether it produced anything
 *   * persist that outcome so the backoff factor can actually grow
 *
 * Keeping them here means the "3 no-op runs then double the interval" rule has
 * exactly one implementation, and the ticker never touches the counter.
 */
import type { Pool } from 'pg';

import { recordScoutBrief } from './scout-brief.js';

export interface WakeDeps {
  pool: Pool;
  wsHub: {
    publishVisual(kind: string, frame: Record<string, unknown>): void;
  };
  /** Owner timezone for the brief's stamp; the chrono engine owns the default. */
  ownerTimezone?: string;
  /** Reads `global.owner_timezone` at wake time so an edit applies immediately. */
  getOwnerTimezone?: () => Promise<string>;
  /** Optional model hook; when absent the wake is a deterministic sweep. */
  modelRouter?: {
    chatCompletion(input: Record<string, unknown>): Promise<{
      message: { content: string | null };
      usage: { totalTokens: number };
    }>;
  };
  scrubber: { scrub(value: string): string };
}

export interface ScheduledWakeInput {
  readonly agentId: string;
  readonly zoneId: string;
  readonly wakeReason: string;
  readonly tokenBudget: number;
  readonly kind: string;
}

export interface ScheduledWakeResult {
  readonly productive: boolean;
  readonly summary: string;
}

/** Marks a schedule's wake as productive or not; the ticker reads the streak. */
/** Consecutive empty runs before the interval doubles (spec default 3). */
const NOOP_BACKOFF_THRESHOLD = 3;

export async function markScheduleOutcome(
  pool: Pool,
  scheduleId: string,
  productive: boolean,
): Promise<void> {
  if (productive) {
    // Real work happened: reset the streak and the factor together.
    await pool.query(
      `UPDATE agent_schedules
          SET consecutive_noop_runs = 0, current_backoff_factor = 1
        WHERE schedule_id = $1`,
      [scheduleId],
    );
    return;
  }

  // Increment the streak and, once it reaches the threshold, double the factor.
  // Without the second half the streak was recorded but never acted on, so a
  // schedule that kept producing nothing kept running at full cadence.
  await pool.query(
    `UPDATE agent_schedules
        SET consecutive_noop_runs = consecutive_noop_runs + 1,
            current_backoff_factor = CASE
              WHEN consecutive_noop_runs + 1 >= $2
                THEN LEAST(current_backoff_factor * 2, 16)
              ELSE current_backoff_factor
            END
      WHERE schedule_id = $1`,
    [scheduleId, NOOP_BACKOFF_THRESHOLD],
  );
}

/**
 * Runs one scheduled wakeup.
 *
 * A wake is "productive" when it changed observable state: a task existed to
 * advance, a queued task was dispatched, or the model produced a reply. A wake
 * that finds nothing to do is a no-op, which is what the backoff exists for.
 */
export async function runScheduledWake(
  deps: WakeDeps,
  input: ScheduledWakeInput,
): Promise<ScheduledWakeResult> {
  // Spec 4.2: a baseline pulse starts with the Analyst NPC surveying the town,
  // and management rolls H1/H2/H3 from that brief. The brief is recorded first,
  // so the patrol prompt below reads this pulse's own snapshot rather than last
  // week's. A brief failure must not cancel the wake.
  let scoutBrief: string | null = null;
  if (input.kind === 'SYSTEM_LIFE_PULSE') {
    try {
      const liveTz = deps.getOwnerTimezone
        ? await deps.getOwnerTimezone().catch(() => null)
        : null;
      const timezone = liveTz ?? deps.ownerTimezone;
      const recorded = await recordScoutBrief(deps.pool, {
        ...(timezone ? { ownerTimezone: timezone } : {}),
      });
      scoutBrief = recorded.lastScoutBrief;
      deps.wsHub.publishVisual('SCOUT_BRIEF_READY', {
        agentId: input.agentId,
        rollCount: recorded.rollCount,
        brief: recorded.lastScoutBrief.slice(0, 400),
      });
    } catch {
      // The patrol still runs on the raw wake reason; the missing brief is
      // visible in the horizon's unchanged roll_count.
      scoutBrief = null;
    }
  }

  // A wake with an agent that has queued work is productive by definition: it
  // hands the work to the executor.
  const queued = await deps.pool.query<{ task_id: string }>(
    `SELECT task_id FROM tasks
      WHERE assigned_agent_id = $1 AND status = 'QUEUED'
      ORDER BY priority DESC, created_at ASC LIMIT 1`,
    [input.agentId],
  );
  const taskId = queued.rows[0]?.task_id;

  if (taskId) {
    deps.wsHub.publishVisual('SCHEDULE_WAKE_DISPATCHED', {
      agentId: input.agentId,
      taskId,
      wakeReason: input.wakeReason,
    });
    return { productive: true, summary: `dispatched queued task ${taskId}` };
  }

  // No queued work: this is a patrol wake. Ask the model whether anything in the
  // town deserves attention; without a model the wake reports itself as a noop
  // rather than pretending to have done work.
  if (!deps.modelRouter) {
    await deps.pool.query(
      `INSERT INTO agent_activation_logs
         (agent_id, agent_role, wakeup_source, zone_id, plane, summary_text, status)
       VALUES ($1, $2, $3, $4, $5, $6, $7)`,
      [
        input.agentId,
        'MAYOR',
        input.kind,
        input.zoneId,
        'ACTION',
        deps.scrubber.scrub(`patrol: ${input.wakeReason}`).slice(0, 300),
        'COMPLETED',
      ],
    );
    return { productive: false, summary: 'patrol with no model configured' };
  }

  const res = await deps.modelRouter.chatCompletion({
    routingTag: 'tier:workhorse',
    messages: [
      {
        role: 'system',
        content:
          '你正在做例行巡镇。如果发现需要处理的事项，用一句话说明；如果无事，只回答 [NOOP]。',
      },
      {
        role: 'user',
        content: scoutBrief
          ? `${scoutBrief}\n\n本次唤醒：${input.wakeReason}`
          : input.wakeReason,
      },
    ],
    maxTokens: 120,
    quotaContext: {
      zoneId: input.zoneId,
      agentId: input.agentId,
      isSystemOverhead: true,
    },
  });

  const reply = deps.scrubber.scrub(res.message.content ?? '').trim();
  const isNoop = reply.length === 0 || reply.includes('[NOOP]');

  await deps.pool.query(
    `INSERT INTO agent_activation_logs
       (agent_id, agent_role, wakeup_source, zone_id, plane, summary_text, status)
     VALUES ($1, $2, $3, $4, $5, $6, $7)`,
    [
      input.agentId,
      'MAYOR',
      input.kind,
      input.zoneId,
      'ACTION',
      reply.slice(0, 400),
      'COMPLETED',
    ],
  );

  return {
    productive: !isNoop,
    summary: isNoop ? 'model reported noop' : reply.slice(0, 200),
  };
}
