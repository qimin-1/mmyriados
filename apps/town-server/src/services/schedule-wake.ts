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

import type { AgentRole } from '@ai-town/shared-types';

import { metricsFromUsage, noModelMetrics, writeActivation } from './activation-log.js';
import { canCallTool } from './tool-rbac.js';

/**
 * Tools that need a task in flight, which a patrol does not have.
 *
 * `connectZoneTool` refuses outright when `taskId` is empty, so offering it on a wake meant the
 * model picked it and every call failed.
 */
const PATROL_UNSUPPORTED_TOOLS: ReadonlySet<string> = new Set([
  'connect_zone',
  'disconnect_zone',
  'save_depot_artifact',
  'register_async_job',
  'request_human_screen_assist',
]);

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
  /**
   * Metadata tools a patrol wake may actually call.
   *
   * A pulse that can only emit one sentence cannot roll the strategic horizons,
   * set its own follow-up alarm, or dispatch a task -- which is the whole point of
   * waking a manager. The definitions come from the kernel catalog; the caller
   * decides which roles may see which (spec 2.2.3).
   */
  patrolTools?: readonly unknown[];
  /**
   * Hands a queued task to the executor and reports whether it really started.
   *
   * Without this the wake could only announce an existing backlog. Finding a QUEUED
   * row is not work: the row needs a `TASK_DISPATCH`, and the executor is the thing
   * that turns one into a run (F13).
   */
  dispatchQueuedTask?: (input: {
    readonly taskId: string;
    readonly agentId: string;
    readonly zoneId: string;
    readonly reason: string;
  }) => Promise<boolean>;
  /**
   * Runs one tool call from the patrol, using the same dispatcher every other
   * agent step uses, so RBAC and workspace rules apply unchanged.
   */
  runPatrolTool?: (input: {
    readonly agentId: string;
    readonly zoneId: string;
    readonly toolName: string;
    readonly args: Record<string, unknown>;
  }) => Promise<{ ok: boolean; content: string }>;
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

/*
 * There is no producer-side backoff here (F14).
 *
 * This module used to export `markScheduleOutcome`, which incremented the no-op
 * streak and doubled the factor up to 16 on its own. The chrono engine's
 * `advanceSchedule` does the same thing for the same row, so the same empty run was
 * counted twice. The engine is the single owner: it is the one place that knows the
 * next planned time, and it caps the factor at 8 as the spec requires.
 */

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

  /*
   * Finding a QUEUED task is not work (F13).
   *
   * The branch below used to publish a visual frame and return `productive: true`
   * without dispatching anything, so a wake that merely noticed a backlog cleared
   * the no-op streak. A backlog in the DB may also belong to another dispatcher's
   * CURRENT run, which made "someone else took it" look like this wake's output.
   * The hand-off below goes through the executor; productivity is reported only if
   * it actually accepted the task.
   */
  const queued = await deps.pool.query<{ task_id: string }>(
    `SELECT task_id FROM tasks
      WHERE assigned_agent_id = $1 AND status = 'QUEUED'
      ORDER BY priority DESC, created_at ASC LIMIT 1`,
    [input.agentId],
  );
  const taskId = queued.rows[0]?.task_id;

  if (taskId) {
    const dispatched =
      (await deps.dispatchQueuedTask?.({
        taskId,
        agentId: input.agentId,
        zoneId: input.zoneId,
        reason: input.wakeReason,
      })) ?? false;
    deps.wsHub.publishVisual('SCHEDULE_WAKE_DISPATCHED', {
      agentId: input.agentId,
      taskId,
      wakeReason: input.wakeReason,
      dispatched,
    });
    /*
     * A task the executor refused (no agent, parked, already finished) is reported
     * as found-but-not-run, not as output. It is also NOT a noop: the wake did
     * reach a real queued row, so the streak should neither advance nor reset on it.
     */
    return dispatched
      ? { productive: true, summary: `dispatched queued task ${taskId}` }
      : { productive: false, summary: `queued task ${taskId} was not dispatched` };
  }

  /*
   * The role has to come from the row. It was hardcoded to 'MAYOR', so every
   * sentinel and manager pulse was recorded as the mayor in
   * agent_activation_logs — the activation report could not tell who did what.
   */
  const agentRow = await deps.pool.query<{ role: string }>(
    `SELECT role FROM agents WHERE agent_id = $1`,
    [input.agentId],
  );
  const agentRole = agentRow.rows[0]?.role ?? 'MAYOR';

  // No queued work: this is a patrol wake. Ask the model whether anything in the
  // town deserves attention; without a model the wake reports itself as a noop
  // rather than pretending to have done work.
  if (!deps.modelRouter) {
    // No model ran, so the cost is genuinely zero — but it has to be written as zero
    // rather than left out, or the report reads it as "unknown" forever.
    await writeActivation(deps.pool, {
      agentId: input.agentId,
      agentRole,
      wakeupSource: input.kind,
      zoneId: input.zoneId,
      plane: 'ACTION',
      summary: deps.scrubber.scrub(`patrol: ${input.wakeReason}`).slice(0, 300),
      status: 'COMPLETED',
      metrics: noModelMetrics(),
    });
    return { productive: false, summary: 'patrol with no model configured' };
  }

  /*
   * A patrol wake carries tools.
   *
   * Without them the model could only emit one sentence: it could not roll the
   * strategic horizons, set its own follow-up alarm, or dispatch the task it just
   * decided was needed. `maxTokens: 120` reinforced that — the answer was capped
   * before a tool call could be written. A manager pulse that cannot act is a
   * heartbeat, not a patrol.
   */
  /*
   * The context an executor hop gets, assembled for a wake too.
   *
   * This was three literal lines: no role prompt from `prompt_templates`, no core memory
   * blocks, no facts, no world digest. A scheduled wake was the one place an agent woke up
   * without knowing who it was — the executor assembles all four and the wake path
   * assembled none. Every read below is best-effort: a missing table degrades to the old
   * three-line prompt rather than stopping the patrol.
   */
  const roleKey = 'role:' + agentRole;
  const [rolePrompt, coreBlocks, facts, digest] = await Promise.all([
    deps.pool
      .query<{ active_prompt_text: string }>(
        `SELECT active_prompt_text FROM prompt_templates
          WHERE template_key = $1 ORDER BY updated_at DESC LIMIT 1`,
        [roleKey],
      )
      .then((res) => (res.rows[0]?.active_prompt_text ?? '').trim())
      .catch(() => ''),
    deps.pool
      .query<{ block_label: string; block_content: string }>(
        `SELECT block_label, block_content FROM agent_core_memory_blocks
          WHERE agent_id = $1 ORDER BY block_label ASC LIMIT 6`,
        [input.agentId],
      )
      .then((res) =>
        res.rows.map((row) => `- ${row.block_label}: ${row.block_content}`).join('\n'),
      )
      .catch(() => ''),
    deps.pool
      .query<{ content: string }>(
        `SELECT content FROM memories WHERE namespace = $1
          ORDER BY updated_at DESC LIMIT 6`,
        [
          agentRole === 'MAYOR'
            ? 'mem:mayor:global'
            : agentRole === 'ZONE_MANAGER' || agentRole === 'MINISTRY_DIRECTOR'
              ? `mem:mgr:${input.zoneId}`
              : `agent:${input.agentId}`,
        ],
      )
      .then((res) =>
        res.rows.map((row) => `- ${row.content.replace(/\s+/g, ' ').slice(0, 180)}`).join('\n'),
      )
      .catch(() => ''),
    /*
     * `archive_events` has `occurred_at`, not `created_at`.
     *
     * Measured live: `ERROR: column "created_at" does not exist`. The old `.catch(() => '')`
     * turned that into an empty digest, so every patrol ran blind to the town's recent
     * history and nothing was reported. The failure now names itself on the same stream the
     * other best-effort reads use, and the wake continues with no digest.
     */
    deps.pool
      .query<{ summary_text: string }>(
        `SELECT summary_text FROM archive_events
          WHERE event_category IN ('TASK_APPROVED', 'TASK_COMPLETED', 'ZONE_SLOT_OPENED')
          ORDER BY occurred_at DESC LIMIT 5`,
      )
      .then((res) => res.rows.map((row) => `- ${row.summary_text.slice(0, 160)}`).join('\n'))
      .catch((err: unknown) => {
        deps.wsHub.publishVisual('WAKE_DIGEST_UNAVAILABLE', {
          agentId: input.agentId,
          reason: err instanceof Error ? err.message.slice(0, 200) : String(err).slice(0, 200),
        });
        return '';
      }),
  ]);

  const systemPrompt = [
    rolePrompt.length > 0 ? rolePrompt : '',
    '你正在做例行巡镇。你可以调用工具查看状态、滚动战略视野、建立回访闹钟或派发工单。',
    '先看清楚再动手：只处理真正需要处理的事，不要为了有产出而制造工作。',
    '如果确实无事，只回答 [NOOP]。',
    coreBlocks.length > 0 ? `\n你长期记住的要点：\n${coreBlocks}` : '',
    facts.length > 0 ? `\n你记下的事实：\n${facts}` : '',
    digest.length > 0 ? `\n最近镇上发生的事：\n${digest}` : '',
  ]
    .filter((part) => part.length > 0)
    .join('\n');

  const messages: Array<Record<string, unknown>> = [
    { role: 'system', content: systemPrompt },
    {
      role: 'user',
      content: scoutBrief ? `${scoutBrief}\n\n本次唤醒：${input.wakeReason}` : input.wakeReason,
    },
  ];

  /*
   * Only the tools this role may actually call, and only the ones a patrol can satisfy.
   *
   * The full kernel manifest was forwarded to every role, so `sentinel` saw and called
   * `inspect_state_probe` and the activation log recorded `inspect_state_probe: failed` on
   * every wake. A patrol also has no task in flight, which makes the hop tools
   * (`connect_zone`, `disconnect_zone`) fail by construction — they are absent from the
   * manifest rather than offered and refused.
   */
  const toolDefs = (deps.patrolTools ?? []).filter((tool) => {
    const name = String((tool as { function?: { name?: unknown } }).function?.name ?? '');
    if (name.length === 0) return false;
    if (PATROL_UNSUPPORTED_TOOLS.has(name)) return false;
    return canCallTool(agentRole as AgentRole, name);
  });
  let reply = '';
  let toolRuns = 0;
  /** Tool calls that returned ok; a run of only failures is not progress. */
  let toolRunsOk = 0;
  const toolNotes: string[] = [];
  /*
   * What the patrol cost.
   *
   * Only the no-model branch was writing a full row; this path kept the seven-column INSERT,
   * so the wake that actually called a model was the one the report could not price. Summed
   * across the rounds because a patrol may act, observe and act again.
   */
  const patrolStartedAt = Date.now();
  let promptTokens = 0;
  let thinkingTokens = 0;
  let outputTokens = 0;

  /*
   * Bounded loop: a patrol may act, see the result, and act once more. Three
   * rounds is enough for "roll the horizon, then dispatch what it surfaced" and
   * cannot become an open-ended agent session — a pulse is a scheduled nudge, not
   * a task.
   */
  for (let round = 0; round < 3; round += 1) {
    const res = await deps.modelRouter.chatCompletion({
      routingTag: 'tier:workhorse',
      messages,
      maxTokens: 1600,
      ...(toolDefs.length > 0 ? { tools: toolDefs } : {}),
      quotaContext: {
        zoneId: input.zoneId,
        agentId: input.agentId,
        isSystemOverhead: true,
        tokenBudget: input.tokenBudget,
      },
    });

    const roundUsage = metricsFromUsage(
      (res as { usage?: unknown }).usage,
      Date.now() - patrolStartedAt,
    );
    promptTokens += roundUsage.promptTokens;
    thinkingTokens += roundUsage.thinkingTokens;
    outputTokens += roundUsage.outputTokens;

    const message = res.message as {
      content?: string | null;
      reasoning_content?: string | null;
      tool_calls?: Array<{ id?: string; function?: { name?: string; arguments?: string } }>;
    };
    const text = deps.scrubber.scrub(message.content ?? '').trim();
    if (text) reply = text;

    const calls = message.tool_calls ?? [];
    if (calls.length === 0 || !deps.runPatrolTool) break;

    // The assistant turn has to be echoed before the tool results, or the next
    // request is malformed and the model re-asks for the same call forever.
    /*
     * The assistant turn is echoed back with its reasoning intact.
     *
     * `reasoning_content` was dropped, so a thinking model re-derived its reasoning every
     * round, and a provider that treats reasoning as part of the turn rejected the
     * message. Carried through when the model returned one — the field is optional and
     * most non-thinking models never set it.
     */
    const reasoning = (message as { reasoning_content?: string | null }).reasoning_content;
    messages.push({
      role: 'assistant',
      content: message.content ?? '',
      tool_calls: calls,
      ...(typeof reasoning === 'string' && reasoning.length > 0
        ? { reasoning_content: reasoning }
        : {}),
    });

    for (const call of calls) {
      const name = String(call.function?.name ?? '');
      let args: Record<string, unknown> = {};
      try {
        args = JSON.parse(call.function?.arguments ?? '{}') as Record<string, unknown>;
      } catch {
        args = {};
      }
      const outcome = await deps.runPatrolTool({
        agentId: input.agentId,
        zoneId: input.zoneId,
        toolName: name,
        args,
      }).catch((err: unknown) => ({
        ok: false,
        content: err instanceof Error ? err.message : String(err),
      }));
      toolRuns += 1;
      if (outcome.ok) toolRunsOk += 1;
      toolNotes.push(`${name}: ${outcome.ok ? 'ok' : 'failed'}`);
      messages.push({
        role: 'tool',
        tool_call_id: call.id ?? `call_${String(toolRuns)}`,
        content: outcome.content.slice(0, 4000),
      });
    }
  }

  /*
   * No-op means "nothing worked", not "no call was made".
   *
   * `toolRuns === 0` treated a patrol whose every tool failed as productive: it reset
   * the no-op streak, kept full cadence and wrote COMPLETED for work that never
   * happened. A run counts as progress only when at least one tool returned ok or the
   * model produced a real reply (not `[NOOP]`).
   */
  const replied = reply.length > 0 && !reply.includes('[NOOP]');
  const isNoop = toolRunsOk === 0 && !replied;
  const summary =
    toolRuns > 0
      ? `${String(toolRuns)} tool run(s), ${String(toolRunsOk)} ok: ${toolNotes.join(', ')}`
      : reply;

  await writeActivation(deps.pool, {
    agentId: input.agentId,
    agentRole,
    wakeupSource: input.kind,
    zoneId: input.zoneId,
    plane: 'ACTION',
    summary: summary.slice(0, 400),
    status: 'COMPLETED',
    metrics: {
      durationMs: Date.now() - patrolStartedAt,
      promptTokens,
      thinkingTokens,
      outputTokens,
    },
  });

  return {
    productive: !isNoop,
    summary: isNoop ? 'model reported noop' : summary.slice(0, 200),
  };
}
