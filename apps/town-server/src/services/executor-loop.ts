/**
 * Task executor, tool-loop half.
 *
 * One dispatch runs up to MAX_STEPS model turns; each turn may call real tools.
 *
 * This module holds only control flow: which hop, whether to continue, when to
 * stop. Context, messages, tool execution and settlement are all supplied as
 * functions, so the loop can be driven with fakes and carries no storage logic.
 */
import { QuotaBlockedError } from '@ai-town/model-router';
import type { ChatMessage, ToolDefinition } from '@ai-town/model-router';
import { cfg } from '@ai-town/shared-types';
import type { AgentRole } from '@ai-town/shared-types';

import type { AgentIdentityRow, TaskIdentityRow } from './task-executor-repo.js';
import { executeToolCall, type CallDeps } from './executor-call.js';
import type { ContextInput } from './executor-context.js';
import { MAX_TOOL_OUTPUT, readHopResponse, type ToolCallLike } from './executor-hop.js';

/**
 * Wall clock for one model call, from config so a slower model needs no code change.
 * A reasoning model spends most of its time thinking; the router's 60s default was
 * measured to time out on a task that had already finished its work.
 */
const LLM_TIMEOUT_MS = cfg('gateway.llm_timeout_ms');
import { describeTrace, makeTraceEntry, type StepTraceEntry } from './step-trace.js';
import { assistantTurn, systemTurn, toolResultTurn, userTurn } from './executor-messages.js';
import { KERNEL_TOOL_DEFINITIONS } from './kernel-tools.js';
import type { PersistedTurn } from './task-checkpoint-turns.js';
import { canCallTool } from './tool-rbac.js';
import { metricsFromUsage } from './activation-log.js';
import {
  RepeatedCallBreaker,
  TokenRateWindow,
  resolveMaxSteps,
  toolCallRoute,
} from './loop-guards.js';
import { stepCeilingSummary, stepStageLabel } from './task-executor-support.js';

/**
 * Hard ceiling on tool round trips (spec 2.3 hop-depth discipline).
 *
 * Was a literal 8: a task that needed nine hops failed at the ceiling and a trivial one
 * was still allowed eight. Resolved per task from `executor.max_steps`, with a larger
 * token allowance lifting it and the spec's 8–24 range as the absolute bound.
 */
const DEFAULT_MAX_STEPS = cfg('executor.max_steps');
/**
 * A token estimate for a piece of text.
 *
 * Four characters per token is the rule of thumb for mixed Chinese/ASCII, and it is used
 * here rather than imported because this number only drives a UI rate display — being
 * slightly off costs a slightly wrong pixel, while pulling a real tokeniser into the hot
 * loop would cost real milliseconds per hop.
 */
function estimateTokens(text: string): number {
  if (text.length === 0) return 0;
  return Math.max(1, Math.round(text.length / 4));
}

/** Default completion budget per hop. */
// A marker-style tool call is a multi-line XML block with JSON arguments, so a
// hop needs enough room to finish one. At 800 the call was truncated mid-marker,
// recovery found nothing, and every step burned until the ceiling.
const MAX_TOKENS_PER_HOP = 4096;

/**
 * Where an orb starts and where it lands, by type.
 *
 * Every orb used to pass `task.target_zone_id` as both ends, so the bezier the
 * renderer builds had zero length and every ball bobbed in place instead of crossing
 * the town. Spec 8.1 defines each colour's route.
 */
function orbRoute(orbType: string, targetZoneId: string): { from: string; to: string } {
  switch (orbType) {
    case 'PLAYBOOK':
      // Teaching: library out to whoever needs the lesson.
      return { from: 'zone.library', to: targetZoneId };
    case 'DEPOT':
      // Logistics: the task's zone hands its artifact to the depot.
      return { from: targetZoneId, to: 'zone.depot' };
    case 'INSPECTION':
      // Review: the citadel sends its inspector out to the work under review.
      return { from: 'zone.citadel', to: targetZoneId };
    case 'PERCEPTION':
      // Sensors report inward.
      return { from: 'zone.perception', to: 'zone.citadel' };
    case 'TOOL_CALL':
    default:
      /*
       * Resolved by `toolCallRoute` at the call site, which knows the tool name. This
       * default was `{ from: targetZoneId, to: targetZoneId }` for every tool, so the
       * renderer built a zero-length bezier and each orb bobbed in place.
       */
      return { from: targetZoneId, to: 'zone.citadel' };
  }
}

export interface LoopOutcome {
  readonly replyText: string;
  readonly tokensUsed: number;
  readonly suspended: boolean;
  /** True when the suspension is a background job, not a waiting human. */
  readonly parkedAsync?: boolean;
}

export interface LoopDeps {
  /** Reads a zone's declared business tools; supplied by the caller. */
  loadZoneTools: (zoneId: string) => Promise<ToolDefinition[]>;
  /** Builds the six context slots for one step. */
  loadContext: (input: ContextInput) => Promise<{
    systemPromptMessages: readonly string[];
    /** Turns restored from the checkpoint, oldest first. */
    recentTurns?: readonly PersistedTurn[];
    /** True when the prompt reached the compaction threshold (default 85%). */
    compactionDue?: boolean;
  }>;
  /**
   * Writes this step's turns to the checkpoint.
   *
   * In-memory `messages` dies with the process: without this, a restart or a
   * quota parking resumes the task with no memory of what it already did.
   */
  persistTurns?: (turns: readonly PersistedTurn[]) => Promise<void>;
  /** Folds old turns into the checkpoint's compacted summary. */
  compactTurns?: () => Promise<void>;
  modelRouter: {
    chatCompletion(input: {
      routingTag?: string;
      /**
       * The agent's pinned model, when it has one.
       *
       * Function calling, thinking gears and the context ceiling all vary by
       * model, so a pin has to reach the real work: previously only the idle
       * sideband chat passed it, and a worker the owner pinned to one model kept
       * running on whatever the routing pool picked.
       */
      modelId?: string;
      messages: ChatMessage[];
      /**
       * Wall clock for this call. A reasoning model spends most of its time before
       * the first visible token, and the router's 60s default was measured to cut a
       * finished task off mid-hop.
       */
      timeoutMs?: number;
      /**
       * Native function-calling declarations, in deterministic name order.
       *
       * Passing them is what makes the prefix cache stable (spec §3.3 red line
       * 8) and what lets the model call a tool by schema instead of by writing
       * DSML markers into prose. The marker recovery path stays as a fallback
       * for gateways that ignore `tools`.
       */
      tools?: ToolDefinition[];
      maxTokens?: number;
      quotaContext?: Record<string, unknown>;
      signal?: AbortSignal;
    }): Promise<{
      message: { content: string | null; tool_calls?: ToolCallLike[]; reasoning_content?: string };
      usage: { totalTokens: number };
    }>;
  };
  /** Owner-initiated cancellation, forwarded to every model hop. */
  signal?: AbortSignal;
  dispatcher: CallDeps['dispatcher'];
  scrubber: CallDeps['scrubber'];
  isEmergencyStopped: () => boolean;
  publishPulse: (item: { kind: 'THINKING' | 'TRAFFIC' | 'MATRIX'; data: Record<string, unknown> }) => void;
  publishVisual: (kind: string, frame: Record<string, unknown>) => void;
  settle: (input: {
    replyText: string;
    tokensUsed: number;
    agentRole: string;
    /**
     * Wall-clock time this run held the agent.
     *
     * Optional so an existing caller of `runToolLoop` in a test keeps compiling; when it
     * is absent the activation row records zero, which is the honest answer for a caller
     * that did not time the run.
     */
    durationMs?: number;
    /** The real three-way token split, accumulated across hops. */
    tokenSplit?: { promptTokens: number; thinkingTokens: number; outputTokens: number };
  }) => Promise<void>;
  /**
   * The run's spend, reported after every hop.
   *
   * The loop only settles on the clean path; a throw takes the accumulator with it
   * and the task row stays at zero. That both silences the soft budget for a task
   * stuck in the healing ladder and reports zero usage for real upstream spend.
   * Reporting per hop means the executor always holds a number worth charging.
   */
  onSpend?: (tokensSoFar: number) => void;
  ownerTimezone?: string;
}

export async function runToolLoop(
  deps: LoopDeps,
  task: TaskIdentityRow,
  agent: AgentIdentityRow,
): Promise<LoopOutcome> {
  // The activation row needs elapsed time, and this is the only point that knows it.
  const runStartedAt = Date.now();
  const objective = deps.scrubber.scrub(JSON.stringify(task.objective_spec).slice(0, 1200));

  /*
   * A delivered OTP reaches the task as `objective_spec.otpDelivery` — the dump
   * above already contains it, but buried in JSON. Stated plainly, the worker
   * uses the code instead of calling `request_human_screen_assist` again and
   * parking a task the owner already unblocked.
   */
  const otp = (task.objective_spec as { otpDelivery?: Record<string, unknown> }).otpDelivery;
  const otpLine =
    otp && typeof otp['code'] === 'string' && otp['code'].length > 0
      ? `\n[OTP] 主人已通过设备 ${String(otp['deviceId'] ?? '?')} 投递验证码（${String(
          otp['deliveredAt'] ?? '',
        )}）：${otp['code']}。需要时直接填入并继续，不要再请求人工协助。`
      : '';

  const kernel: ToolDefinition[] = [];
  for (const def of KERNEL_TOOL_DEFINITIONS) {
    if (canCallTool(agent.role as AgentRole, def.function.name)) kernel.push(def);
  }
  const zoneTools = await deps.loadZoneTools(task.target_zone_id);
  /*
   * Deterministic order, spec §3.3 / red line 8.
   *
   * Model APIs put `tools` ahead of the system prompt, so the serialized tool
   * block is the front of the prefix cache. Building this list as
   * `[...kernel, ...zoneTools]` made the order depend on declaration order and
   * on whatever the zone manifest happened to return — two runs of the same
   * task could serialize a different prefix and evict the cache for every
   * subsequent step of a long turn.
   *
   * Sorting by tool name (byte order, locale-independent) makes the prefix a
   * pure function of which tools are mounted, not of how they were gathered.
   */
  /*
   * One declaration per name.
   *
   * A zone can declare a tool the kernel already provides — `peek_town_context` is
   * the common one — and the merge used to concatenate and sort, which put the same
   * name in the manifest twice. An OpenAI-compatible provider rejects the whole
   * request with a bare 400 "Invalid request" for that, so every hop of every task in
   * such a zone failed with no hint about the cause. The kernel's definition wins:
   * it is the one whose schema the dispatcher's kernel branch actually implements.
   */
  /*
   * Zone manifests declare every tool the zone can host, not what this role may
   * call. Offering the forbidden ones made the model waste hops discovering the
   * RBAC refusal (measured: a WORKER_NPC on a citadel task called
   * `upsert_life_concierge_item` and `list_my_schedules` and got refused). Filter
   * the zone set through the same matrix the dispatcher enforces.
   */
  const roleAllowedZoneTools = zoneTools.filter((tool) =>
    canCallTool(agent.role as AgentRole, tool.function.name),
  );
  const byName = new Map<string, ToolDefinition>();
  for (const tool of [...roleAllowedZoneTools, ...kernel]) {
    byName.set(tool.function.name, tool);
  }
  const tools: ToolDefinition[] = [...byName.values()].sort((a, b) =>
    a.function.name < b.function.name ? -1 : a.function.name > b.function.name ? 1 : 0,
  );

  const context = await deps.loadContext({
    pool: undefined as never,
    agentId: agent.agent_id,
    role: agent.role,
    zoneId: task.target_zone_id,
    taskId: task.task_id,
    objective,
    tools,
    ...(deps.ownerTimezone ? { ownerTimezone: deps.ownerTimezone } : {}),
  });

  const messages: ChatMessage[] = [];
  for (const slot of context.systemPromptMessages) {
    messages.push(systemTurn(slot));
  }
  // Resume path: replay the turns this task already took, so a task that parked
  // overnight continues from its own history rather than from the prompt alone.
  const restored = context.recentTurns ?? [];
  for (const turn of restored) {
    if (turn.role === 'assistant') {
      // Replay the calls with the text: a tool result whose call id is missing
      // from the preceding assistant turn is rejected by every provider.
      messages.push(assistantTurn(turn.content, turn.tool_calls ?? [], turn.reasoning_content));
    } else if (turn.role === 'tool') {
      messages.push(toolResultTurn(turn.toolCallId ?? '', turn.toolName ?? 'tool', turn.content));
    } else {
      messages.push({ role: 'user', content: turn.content });
    }
  }
  // The objective is the current instruction, not a replay: skip it when the
  // last restored turn already carried the same text.
  const lastRestored = restored[restored.length - 1];
  if (
    otpLine.length > 0 ||
    !lastRestored ||
    lastRestored.role !== 'user' ||
    lastRestored.content !== objective
  ) {
    messages.push(userTurn(objective + otpLine));
  }

  // Threshold crossed: fold the oldest turns before the next hop, so the prompt
  // stops growing instead of being clamped turn by turn at request time.
  if (context.compactionDue) {
    await deps.compactTurns?.().catch(() => undefined);
  }

  let tokensUsed = 0;
  let replyText = '';
  const trace: StepTraceEntry[] = [];

  // The soft budget is checked per hop rather than at settle: by the time a task
  // settles it has already spent the overshoot, and the spec asks for a graceful
  // interrupt that keeps the checkpoint (spec §5.3).
  const taskBudget = Number(task.virtual_token_limit ?? 0);
  const spentBefore = Number(task.tokens_consumed ?? 0);

  /*
   * The run's real token split, accumulated hop by hop.
   *
   * The loop is the only place that sees each response's `usage`, so it is the only place that
   * can report the three columns honestly. Settle used to write the whole total into
   * `prompt_tokens` and zeros into the other two.
   */
  const tokenSplit = { promptTokens: 0, thinkingTokens: 0, outputTokens: 0 };
  const maxSteps = resolveMaxSteps({
    configured: DEFAULT_MAX_STEPS,
    tokenBudget: Number(task.virtual_token_limit ?? 0),
  });
  /*
   * A model that re-asks for the call it just made burns the whole budget producing
   * identical output. The window and the breaker live in `loop-guards` so both are
   * testable without a model or a socket.
   */
  const rateWindow = new TokenRateWindow();
  const repeatBreaker = new RepeatedCallBreaker();
  /*
   * The previous hop's measured output. Declared here because the thinking pulse is
   * published *before* the hop it describes: the numbers it carries are the ones the last
   * hop produced, which is the only honest reading available at that point.
   */
  let lastReasoningDelta = 0;
  let lastRateTps = 0;

  for (let step = 0; step < maxSteps; step += 1) {
    if (deps.isEmergencyStopped()) break;

    if (budgetExhausted(spentBefore + tokensUsed, taskBudget)) {
      const blocked = new QuotaBlockedError(
        'ORANGE_SOFT_STOP',
        'task ' + task.task_id + ' reached its token budget (' +
          (spentBefore + tokensUsed) + ' / ' + taskBudget + ')',
        'ZONE',
        task.target_zone_id,
      );
      // What this run already spent has to reach the row before the task parks,
      // or resume re-grants the full budget and the task overshoots again forever.
      blocked.tokensSpent = tokensUsed;
      throw blocked;
    }

    /*
     * The pulse carries the previous hop's real numbers.
     *
     * `reasoningTokensDelta: 0, rateTps: 0` were literals, so the console's waterfall drew
     * a flat line for a model that was visibly thinking. The delta comes from the hop's
     * usage (recorded below) and the rate from a 5s sliding window.
     */
    deps.publishPulse({
      kind: 'THINKING' as const,
      data: {
        agentId: agent.agent_id,
        zoneId: task.target_zone_id,
        stageText: step === 0 ? '执行工单中' : stepStageLabel(step),
        reasoningTokensDelta: lastReasoningDelta,
        rateTps: lastRateTps,
      },
    });

    const quotaContext = {
      zoneId: task.target_zone_id,
      agentId: agent.agent_id,
      taskId: task.task_id,
      isSystemOverhead: false,
      // YELLOW throttles the field workforce, not management: a worker's thinking
      // drops one gear, a manager's does not (spec §5.3).
      isWorkerNpc: agent.role === 'WORKER_NPC',
      // A campaign task is billed against the decree's own daily ceiling as well
      // as the zone's, so one campaign cannot drain every zone it touches.
      ...(task.campaign_id
        ? {
            campaignId: task.campaign_id,
            campaignDailyLimit: Number(task.campaign_daily_token_budget ?? 0),
          }
        : {}),
    };

    let raw = await deps.modelRouter.chatCompletion({
      routingTag: agent.routing_tag,
      // A pin is an explicit owner choice; the routing tag is the fallback.
      ...(agent.preferred_model_id ? { modelId: agent.preferred_model_id } : {}),
      messages,
      // Kernel + zone tools, already sorted by name above.
      tools,
      maxTokens: MAX_TOKENS_PER_HOP,
      quotaContext,
      /*
       * The router's own default is 60s, which a reasoning model blows through: one
       * short answer measured 16s, and a hop carries the whole tool manifest. The
       * budget comes from config so a slower model does not require a code change.
       */
      timeoutMs: LLM_TIMEOUT_MS,
      ...(deps.signal ? { signal: deps.signal } : {}),
    });

    // Each hop's usage, added to the run's totals.
    const hopUsage = metricsFromUsage(
      (raw as { usage?: unknown }).usage,
      Date.now() - runStartedAt,
    );
    tokenSplit.promptTokens += hopUsage.promptTokens;
    tokenSplit.thinkingTokens += hopUsage.thinkingTokens;
    tokenSplit.outputTokens += hopUsage.outputTokens;

    // Seed the recovered call ids with task+step so they are stable per hop.
    let hop = readHopResponse(raw, `${task.task_id}-s${step}`);

    /*
     * Turn this hop's spend into the numbers the next pulse reports.
     *
     * The provider's usage block gives a total, not a reasoning/visible split, so the
     * delta is estimated from the reasoning text the model returned — the only
     * per-hop figure available that is actually about thinking. The rate is a 5-second
     * sliding window, because `delta / elapsed` on a single frame reports an absurd
     * number whenever a hop lands in one burst.
     */
    lastReasoningDelta = estimateTokens(hop.reasoning ?? '');
    lastRateTps = rateWindow.record(lastReasoningDelta);

    // The entry is built after the calls run, so it can carry both what was asked
    // for and what came back. A crash between the two still leaves the console
    // line written below.
    const argPreviews = hop.toolCalls.map((call) =>
      deps.scrubber.scrub(call.function.arguments ?? ''),
    );
    console.log(
      '[executor] ' + task.task_id + ' step ' + step + ': ' +
        (hop.toolCalls.length === 0 ? 'no tool' : hop.toolCalls.map((c) => c.function.name).join(',')) +
        (hop.truncated ? ' (truncated)' : ''),
    );

    // A call cut off mid-marker is not a decision to stop: retry this hop once
    // with double the budget rather than spending a step on a half-written call.
    if (hop.truncated && hop.toolCalls.length === 0) {
      deps.publishPulse({
        kind: 'THINKING' as const,
        data: {
          agentId: agent.agent_id,
          zoneId: task.target_zone_id,
          stageText: '工具调用被截断，加预算重试',
          reasoningTokensDelta: lastReasoningDelta,
          rateTps: lastRateTps,
        },
      });
      // The truncated call was billed too: charge it before replacing `hop`, and
      // fold the retry's own usage into the split (both were missing).
      tokensUsed += hop.tokens;
      raw = await deps.modelRouter.chatCompletion({
        routingTag: agent.routing_tag,
        ...(agent.preferred_model_id ? { modelId: agent.preferred_model_id } : {}),
        messages,
        timeoutMs: LLM_TIMEOUT_MS,
        tools,
        maxTokens: MAX_TOKENS_PER_HOP * 2,
        quotaContext,
        ...(deps.signal ? { signal: deps.signal } : {}),
      });
      const retryUsage = metricsFromUsage(
        (raw as { usage?: unknown }).usage,
        Date.now() - runStartedAt,
      );
      tokenSplit.promptTokens += retryUsage.promptTokens;
      tokenSplit.thinkingTokens += retryUsage.thinkingTokens;
      tokenSplit.outputTokens += retryUsage.outputTokens;
      hop = readHopResponse(raw, `${task.task_id}-s${step}-retry`);
    }
    tokensUsed += hop.tokens;
    // Kept current for the failure path: settlement never runs when a hop throws.
    deps.onSpend?.(tokensUsed);

    if (hop.toolCalls.length === 0) {
      replyText = deps.scrubber.scrub(hop.content);
      // The final answer is a turn too: a task that crashes at settlement should
      // not have to answer again from scratch.
      await deps
        .persistTurns?.([
          {
            turnIndex: step,
            role: 'assistant',
            content: replyText,
            ...(hop.reasoning ? { reasoning_content: hop.reasoning } : {}),
          },
        ])
        .catch(() => undefined);
      break;
    }

    // Preserve the assistant turn verbatim, including reasoning: dropping the
    // trace between hops makes some providers reject the next turn.
    messages.push(assistantTurn(hop.content, hop.toolCalls, hop.reasoning));

    /*
     * A model that repeats the same call burns the step budget producing identical
     * output. Three in a row injects a corrective turn; four stops the loop and parks
     * the task, because at that point the model is not going to explore on its own.
     */
    const breakerVerdict = repeatBreaker.observe(
      hop.toolCalls.map((call) => ({
        name: call.function.name,
        args: call.function.arguments ?? '',
      })),
    );
    if (breakerVerdict !== 'continue') {
      deps.publishPulse({
        kind: 'THINKING' as const,
        data: {
          agentId: agent.agent_id,
          zoneId: task.target_zone_id,
          stageText:
            breakerVerdict === 'warn'
              ? '检测到重复工具调用，注入纠正提示'
              : '重复工具调用达到上限，转人工',
          reasoningTokensDelta: lastReasoningDelta,
          rateTps: lastRateTps,
        },
      });
    }
    if (breakerVerdict === 'stop') {
      await deps
        .persistTurns?.([
          {
            turnIndex: step,
            role: 'assistant',
            content: deps.scrubber.scrub(hop.content),
            tool_calls: hop.toolCalls,
            ...(hop.reasoning ? { reasoning_content: hop.reasoning } : {}),
          },
        ])
        .catch(() => undefined);
      replyText =
        `连续 ${repeatBreaker.count} 次调用相同工具与参数，已停止以免空烧预算；` +
        '当前进展已写入检查点，等待人工接手。';
      deps.publishVisual('ENERGY_ORB_FIRED', {
        orbType: 'INSPECTION',
        fromZoneId: task.target_zone_id,
        toZoneId: 'zone.citadel',
        label: 'repeated-call breaker',
      });
      return {
        replyText,
        tokensUsed,
        suspended: true,
      };
    }
    if (breakerVerdict === 'warn') {
      messages.push(
        userTurn(
          '系统提示：你已经连续多次用完全相同的参数调用同一个工具。' +
            '换一种做法，或直接说明为什么做不到——重复同样的调用不会有新结果。',
        ),
      );
    }

    let suspended = false;
    let parkedAsync = false;
    const resultPreviews: string[] = [];
    const hopTurns: PersistedTurn[] = [];
    for (const call of hop.toolCalls) {
      const outcome = await executeToolCall({ dispatcher: deps.dispatcher, scrubber: deps.scrubber }, call, {
        zoneId: task.target_zone_id,
        agentId: agent.agent_id,
        taskId: task.task_id,
        role: agent.role as AgentRole,
      });
      resultPreviews.push(deps.scrubber.scrub(outcome.content ?? ''));
      console.log(
        '[executor] ' + task.task_id + ' step ' + step + ' ' + call.function.name +
          ' -> ' + (outcome.productive ? 'productive' : 'not-productive') + ': ' +
          deps.scrubber.scrub(outcome.content ?? '').slice(0, 120),
      );

      // Orb only for real execution: an errored or no-op tool reports none.
      if (outcome.orbType) {
        /*
         * A tool call is an outbound action, so its orb starts where the agent stands and
         * lands where the tool lives. The old mapping returned the target zone for both
         * ends, which made the bezier zero-length.
         */
        const route =
          outcome.orbType === 'TOOL_CALL'
            ? toolCallRoute({
                toolName: call.function.name,
                targetZoneId: task.target_zone_id,
                ...(agent.current_zone_id ? { agentZoneId: String(agent.current_zone_id) } : {}),
              })
            : orbRoute(outcome.orbType, task.target_zone_id);
        deps.publishVisual('ENERGY_ORB_FIRED', {
          orbType: outcome.orbType,
          fromZoneId: route.from,
          toZoneId: route.to,
          label: call.function.name,
        });
      }

      const visible = outcome.content.slice(0, MAX_TOOL_OUTPUT);
      messages.push(toolResultTurn(call.id, call.function.name, visible));
      hopTurns.push({
        turnIndex: step,
        role: 'tool',
        toolCallId: call.id,
        toolName: call.function.name,
        content: visible,
      });

      if (outcome.suspendTask) {
        suspended = true;
        if (outcome.parkedAsync) parkedAsync = true;
        break;
      }
    }
    // The hop is persisted only once every tool result is in hand: a crash
    // mid-hop must not leave an assistant turn whose calls have no answers.
    await deps
      .persistTurns?.([
        {
          turnIndex: step,
          role: 'assistant',
          content: deps.scrubber.scrub(hop.content),
          tool_calls: hop.toolCalls,
          ...(hop.reasoning ? { reasoning_content: hop.reasoning } : {}),
        },
        ...hopTurns,
      ])
      .catch(() => undefined);

    // Push one complete entry: which tools, with what arguments, what came back.
    trace.push(
      makeTraceEntry({
        step,
        toolNames: hop.toolCalls.map((call) => call.function.name),
        toolCalls: hop.toolCalls.length,
        contentChars: hop.content.length,
        truncated: hop.truncated === true,
        replyChars: 0,
        argPreviews,
        resultPreviews,
      }),
    );

    if (suspended) {
      return { replyText, tokensUsed, suspended: true, ...(parkedAsync ? { parkedAsync: true } : {}) };
    }
  }

  // A loop that exhausted its steps still owes the reviewer a summary, and that
  // summary should name what the steps actually did.
  if (!replyText) {
    console.log('[executor] ' + task.task_id + ' trace: ' + describeTrace(trace));
    replyText = stepCeilingSummary(maxSteps) + ' (' + describeTrace(trace) + ')';
  }

  await deps.settle({
    replyText,
    tokensUsed,
    agentRole: agent.role,
    durationMs: Math.max(0, Date.now() - runStartedAt),
    tokenSplit,
  });
  // Settlement credited this run. Clearing the running total stops the executor's
  // finally block from charging the same tokens a second time (measured 2.00x).
  deps.onSpend?.(0);
  return { replyText, tokensUsed, suspended: false };
}

/** True when a task has spent its soft budget; a zero limit means unbounded. */
export function budgetExhausted(spentTokens: number, limitTokens: number): boolean {
  if (!Number.isFinite(limitTokens) || limitTokens <= 0) return false;
  return spentTokens >= limitTokens;
}
