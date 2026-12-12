/**
 * One place that writes an activation row with its real cost.
 *
 * Measured on the deployment: the last fifteen `agent_activation_logs` rows all read
 * `0ms / 0 tokens`. Four separate writers inserted the row with no duration and no token
 * columns at all — `logActivation`, the patrol wake's no-model branch, the
 * `PERCEPTION_ALERT` triage, and the skill-index refresh — so the activation report could
 * not answer "what did this cost", which is the whole reason the table exists.
 *
 * The columns are nullable, so a writer that genuinely has no model call must pass zeros
 * explicitly rather than omitting them; that is why the metrics argument is required.
 */
import type { Pool } from 'pg';

export interface ActivationMetrics {
  /** Wall-clock time the activation held an agent, in milliseconds. */
  readonly durationMs: number;
  readonly promptTokens: number;
  readonly thinkingTokens: number;
  readonly outputTokens: number;
}

export interface ActivationRow {
  readonly agentId: string;
  readonly agentRole: string;
  readonly wakeupSource: string;
  readonly zoneId: string;
  readonly plane: string;
  readonly taskId?: string | null;
  readonly summary: string;
  readonly status: string;
  readonly metrics: ActivationMetrics;
}

/** Zero metrics, for a path that never called a model. */
export function noModelMetrics(durationMs = 0): ActivationMetrics {
  return { durationMs, promptTokens: 0, thinkingTokens: 0, outputTokens: 0 };
}

/**
 * Splits a provider `usage` block into the four columns.
 *
 * Providers disagree about the field names; every variant is read, and anything absent is
 * zero rather than NaN. `totalTokens` is never used for `outputTokens`: the difference
 * between the two is the prompt, and writing the total into one column makes the report
 * claim the model generated its own input.
 */
export function metricsFromUsage(
  usage: unknown,
  durationMs: number,
): ActivationMetrics {
  const record = (usage ?? {}) as Record<string, unknown>;
  const num = (value: unknown): number => {
    const parsed = Number(value);
    return Number.isFinite(parsed) && parsed >= 0 ? Math.round(parsed) : 0;
  };

  const prompt = num(record['prompt_tokens'] ?? record['promptTokens'] ?? record['input_tokens']);
  const completion = num(
    record['completion_tokens'] ?? record['completionTokens'] ?? record['output_tokens'],
  );
  /*
   * `thinkingTokens` is the name the router actually emits.
   *
   * `protocol-parsers.ts` returns `{ promptTokens, completionTokens, thinkingTokens, totalTokens }`;
   * every snake_case variant was read and this one was not, so a wake that spent 2610 thinking
   * tokens (recorded in `quota_ledgers`) wrote 0 here.
   */
  const reasoning = num(
    record['thinkingTokens'] ??
      record['thinking_tokens'] ??
      record['reasoning_tokens'] ??
      record['reasoningTokens'] ??
      (record['completion_tokens_details'] as Record<string, unknown> | undefined)?.[
        'reasoning_tokens'
      ],
  );
  const total = num(record['total_tokens'] ?? record['totalTokens']);

  // A provider that reports only a total still has to produce a usable split: attribute
  // it to the prompt, which is the larger half, rather than to the output.
  const resolvedPrompt = prompt > 0 ? prompt : Math.max(0, total - completion);
  const resolvedOutput = completion > 0 ? completion : Math.max(0, total - resolvedPrompt);

  return {
    durationMs: Math.max(0, Math.round(durationMs)),
    promptTokens: resolvedPrompt,
    thinkingTokens: reasoning,
    outputTokens: resolvedOutput,
  };
}

/** Writes one activation row. Every column the table has is set. */
export async function writeActivation(pool: Pool, row: ActivationRow): Promise<void> {
  await pool.query(
    `INSERT INTO agent_activation_logs
       (agent_id, agent_role, wakeup_source, zone_id, plane, task_id, summary_text,
        status, duration_ms, prompt_tokens, thinking_tokens, output_tokens)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)`,
    [
      row.agentId,
      row.agentRole,
      row.wakeupSource,
      row.zoneId,
      row.plane,
      row.taskId ?? null,
      row.summary,
      row.status,
      row.metrics.durationMs,
      row.metrics.promptTokens,
      row.metrics.thinkingTokens,
      row.metrics.outputTokens,
    ],
  );
}
