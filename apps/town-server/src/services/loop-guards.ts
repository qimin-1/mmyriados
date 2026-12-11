/**
 * Gap 8 — three things the loop computed wrong or not at all.
 *
 *   * `MAX_STEPS` was a literal 8, so a task that needed nine hops failed at the ceiling
 *     and a trivial one was allowed eight regardless of its budget.
 *   * `TOOL_CALL` mapped `from` and `to` to the same zone, which makes the 3D bezier
 *     zero-length: every tool call orb bobbed in place instead of crossing the town.
 *   * The thinking pulse wrote `reasoningTokensDelta: 0, rateTps: 0` unconditionally, so
 *     the console's waterfall drew a flat line for a model that was visibly thinking.
 *
 * This module holds the pure parts so each is testable without a model or a socket.
 */

/** Floor and ceiling for a step budget, from config or a task field. */
export const MIN_STEPS = 8;
export const DEFAULT_MAX_STEPS = 16;
export const HARD_MAX_STEPS = 24;

/**
 * The step ceiling for one task.
 *
 * Config first (a deployment may raise it), then the budget: a task with a large token
 * allowance is one that is expected to take more hops, and a task with almost none should
 * not be allowed sixteen. The result is always clamped into the spec's 8–24 range so a
 * typo in config cannot make one task spin forever.
 */
export function resolveMaxSteps(input: {
  readonly configured?: number;
  readonly tokenBudget?: number;
  readonly taskStepLimit?: number;
}): number {
  const candidate =
    numberOr(input.taskStepLimit) ??
    numberOr(input.configured) ??
    // A generous budget is the only signal available for "this one is bigger".
    (numberOr(input.tokenBudget) !== undefined && Number(input.tokenBudget) >= 200_000
      ? HARD_MAX_STEPS
      : DEFAULT_MAX_STEPS);
  return Math.min(HARD_MAX_STEPS, Math.max(MIN_STEPS, Math.round(candidate)));
}

function numberOr(value: unknown): number | undefined {
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : undefined;
}

/**
 * Where a tool call's orb starts and lands.
 *
 * The previous mapping returned the target zone for both ends, so the renderer built a
 * zero-length curve. A tool call is an outbound action: the agent stands in the task's
 * zone and reaches for the zone that owns the tool. Kernel tools that inspect or route
 * reach the citadel; depot writes reach the depot; anything unrecognised stays local,
 * which is at least a real (if short) arc because the two ids differ only when it is.
 */
export function toolCallRoute(input: {
  readonly toolName: string;
  readonly targetZoneId: string;
  readonly agentZoneId?: string;
}): { from: string; to: string } {
  const from = input.agentZoneId && input.agentZoneId.length > 0 ? input.agentZoneId : input.targetZoneId;
  const name = input.toolName;

  if (name === 'save_depot_artifact' || name === 'browse_archive_tree') {
    return { from, to: 'zone.depot' };
  }
  if (
    name === 'peek_town_context' ||
    name === 'read_log_slice' ||
    name === 'dispatch_task' ||
    name === 'approve_or_reject_task' ||
    name === 'open_war_room' ||
    name.startsWith('inspect_')
  ) {
    return { from, to: 'zone.citadel' };
  }
  if (name === 'borrow_skill' || name === 'send_agent_message') {
    return { from, to: 'zone.library' };
  }
  if (name === 'request_human_screen_assist') {
    return { from, to: 'zone.perception' };
  }

  /*
   * A zone business tool belongs to the zone running it.
   *
   * When the agent is already standing in the target zone — the common case — the two ends
   * would be identical and the renderer would draw a zero-length bezier, which is exactly
   * the defect this function exists to fix. So a local hop is drawn from the agent to the
   * depot: a tool's output is what the depot receives, and the arc then says something
   * true about the direction of work.
   */
  if (input.targetZoneId === from) {
    return { from, to: 'zone.depot' };
  }
  return { from, to: input.targetZoneId };
}

/**
 * A sliding window that turns token deltas into a tokens-per-second figure.
 *
 * The pulse carried a hardcoded zero. A window rather than `delta / total`: a burst of
 * tokens in one frame would otherwise report an absurd rate, and the console smooths on
 * top of this already.
 */
export class TokenRateWindow {
  private readonly samples: Array<{ at: number; tokens: number }> = [];

  constructor(
    private readonly windowMs: number = 5_000,
    private readonly now: () => number = Date.now,
  ) {}

  /** Records a delta and returns the rate over the window, in tokens per second. */
  record(delta: number, at: number = this.now()): number {
    if (Number.isFinite(delta) && delta > 0) {
      this.samples.push({ at, tokens: delta });
    }
    const cutoff = at - this.windowMs;
    while (this.samples.length > 0 && this.samples[0]!.at < cutoff) {
      this.samples.shift();
    }
    const total = this.samples.reduce((sum, sample) => sum + sample.tokens, 0);
    const spanMs =
      this.samples.length > 1
        ? Math.max(1, at - this.samples[0]!.at)
        : Math.max(1, this.windowMs);
    return Math.round((total / spanMs) * 1000);
  }
}

/**
 * Detects a model calling the same tool with the same arguments over and over.
 *
 * Measured failure: a hop that re-asks for the call it just made burns the whole step
 * budget producing identical tool output. Three identical calls in a row is enough
 * evidence — a legitimate retry after an error has different arguments, and a legitimate
 * poll has a different argument each time (a timestamp, a cursor).
 */
export class RepeatedCallBreaker {
  private lastKey: string | null = null;
  private repeats = 0;

  constructor(private readonly threshold: number = 3) {}

  /**
   * Records one hop's calls and reports what the loop should do.
   *
   * `warn` injects a corrective message; `stop` suspends the task for a human. A hop
   * with any new call resets the count, because the model is still exploring.
   */
  observe(calls: ReadonlyArray<{ name: string; args: string }>): 'continue' | 'warn' | 'stop' {
    const key = calls
      .map((call) => `${call.name}#${normaliseArgs(call.args)}`)
      .sort()
      .join('|');
    if (calls.length === 0) {
      // No calls means the model answered; a later hop is a new sequence.
      this.lastKey = null;
      this.repeats = 0;
      return 'continue';
    }
    if (key === this.lastKey) {
      this.repeats += 1;
    } else {
      this.lastKey = key;
      this.repeats = 1;
    }
    if (this.repeats >= this.threshold + 1) return 'stop';
    if (this.repeats >= this.threshold) return 'warn';
    return 'continue';
  }

  /** The repeats seen so far, for a message that says how stuck the model is. */
  get count(): number {
    return this.repeats;
  }
}

/** Argument JSON with key order normalised, so `{"a":1,"b":2}` and its reverse match. */
function normaliseArgs(raw: string): string {
  try {
    const parsed = JSON.parse(raw) as unknown;
    return stableStringify(parsed);
  } catch {
    return raw.trim();
  }
}

function stableStringify(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(',')}]`;
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record).sort();
  return `{${keys.map((key) => `${JSON.stringify(key)}:${stableStringify(record[key])}`).join(',')}}`;
}
