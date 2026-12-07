/**
 * Step trace for one dispatch.
 *
 * The service writes nothing to the journal, so a task that burned all eight
 * steps left no evidence of what the model actually asked for. That made the
 * difference between "the tool failed" and "the model never called the tool"
 * invisible from outside.
 *
 * One row per hop, appended to the task's checkpoint as JSON. It is bounded (24
 * entries) and scrubbed, so it cannot grow without limit or leak a secret.
 */

export interface StepTraceEntry {
  readonly step: number;
  readonly toolNames: readonly string[];
  readonly toolCalls: number;
  readonly contentChars: number;
  readonly truncated: boolean;
  readonly replyChars: number;
  /** Scrubbed preview of each call's arguments, in call order. */
  readonly argPreviews?: readonly string[];
  /** Scrubbed preview of each result, in call order. */
  readonly resultPreviews?: readonly string[];
  readonly recordedAt: string;
}

/** Longest tool-name list kept per step. */
const MAX_NAMES = 6;

/** Most entries kept on one task. */
const MAX_ENTRIES = 24;

/** Longest argument/result preview kept per call. */
const MAX_PREVIEW = 180;

export function makeTraceEntry(input: {
  step: number;
  toolNames: readonly string[];
  toolCalls: number;
  contentChars: number;
  truncated: boolean;
  replyChars: number;
  argPreviews?: readonly string[];
  resultPreviews?: readonly string[];
}): StepTraceEntry {
  const clip = (value: string): string =>
    value.length > MAX_PREVIEW ? value.slice(0, MAX_PREVIEW) + '…' : value;
  return {
    step: input.step,
    toolNames: input.toolNames.slice(0, MAX_NAMES),
    toolCalls: input.toolCalls,
    contentChars: input.contentChars,
    truncated: input.truncated,
    replyChars: input.replyChars,
    ...(input.argPreviews
      ? { argPreviews: input.argPreviews.slice(0, MAX_NAMES).map(clip) }
      : {}),
    ...(input.resultPreviews
      ? { resultPreviews: input.resultPreviews.slice(0, MAX_NAMES).map(clip) }
      : {}),
    recordedAt: new Date().toISOString(),
  };
}

/** Appends one entry, keeping only the newest MAX_ENTRIES. */
export function appendTrace(trace: readonly StepTraceEntry[], entry: StepTraceEntry): StepTraceEntry[] {
  const next = [...trace, entry];
  return next.length > MAX_ENTRIES ? next.slice(next.length - MAX_ENTRIES) : next;
}

/**
 * Renders a trace as one readable line per step.
 *
 * Used when a task escalates: the reviewer's reason should say what happened,
 * not only that a limit was reached.
 */
export function describeTrace(trace: readonly StepTraceEntry[]): string {
  if (trace.length === 0) return 'no steps recorded';
  return trace
    .map((entry) => {
      const tools = entry.toolNames.length > 0 ? entry.toolNames.join(',') : 'no-tool';
      const cut = entry.truncated ? ' [truncated]' : '';
      return 's' + entry.step + ' ' + tools + ' x' + entry.toolCalls + cut;
    })
    .join(' | ');
}
