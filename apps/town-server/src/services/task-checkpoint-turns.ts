/**
 * Raw-turn persistence for `task_checkpoints.recent_raw_turns_json`.
 *
 * The executor loop keeps its turns in memory only, so a restart, a lease reap
 * or a quota parking loses the conversation and the resumed task continues
 * blind. The spec answers this with a 50-turn sliding window on the checkpoint
 * and an 85% compaction trigger; both columns existed and neither was written.
 *
 * Every statement is a literal in the `query()` call with bound parameters, so
 * the parameter list and the placeholders are read together. The keep count is
 * bound too, never interpolated.
 */
import type { Pool } from 'pg';

import { ensureReasoningField } from './turn-legalizer.js';

/** One persisted turn; the shape the context assembler consumes. */
export interface PersistedTurn {
  readonly turnIndex: number;
  readonly role: 'user' | 'assistant' | 'tool';
  readonly content: string;
  readonly toolCallId?: string;
  readonly toolName?: string;
  readonly reasoning_content?: string;
  /**
   * The tool calls an assistant turn made.
   *
   * Persisting the assistant text without its calls made the resumed history
   * unanswerable: a replayed assistant turn claiming to have called a tool,
   * followed by tool results addressed to call ids that no longer appeared
   * anywhere. Every provider rejects that pairing, so a task that parked
   * overnight failed on its first hop after resume.
   */
  readonly tool_calls?: ReadonlyArray<{
    readonly id: string;
    readonly type: 'function';
    readonly function: { readonly name: string; readonly arguments: string };
  }>;
  readonly isCurrentTurn?: boolean;
}

/** Keeps the newest `keepLast` turns, appended in order. */
export async function appendRawTurns(
  pool: Pool,
  taskId: string,
  turns: readonly PersistedTurn[],
  keepLast = 50,
): Promise<void> {
  if (turns.length === 0) return;
  /*
   * The window keeps the newest `keepLast` turns by count, so the boundary can fall
   * between a tool call and its answer. A `tool` message with no declaration above it
   * makes every OpenAI-compatible gateway reject the request with a bare 400, so the
   * stored window is legalised here — and again at replay, for rows written before this
   * fix or by an older build.
   */
  const prepared = ensureReasoningField(turns);
  await pool.query(
    "INSERT INTO task_checkpoints (task_id, step_seq, last_step_idempotency, recent_raw_turns_json) VALUES ($1, 0, gen_random_uuid(), $2::jsonb) ON CONFLICT (task_id) DO UPDATE SET recent_raw_turns_json = (SELECT COALESCE(jsonb_agg(t ORDER BY ord), '[]'::jsonb) FROM (SELECT value AS t, ord FROM jsonb_array_elements(task_checkpoints.recent_raw_turns_json || $2::jsonb) WITH ORDINALITY AS x(value, ord) ORDER BY ord DESC LIMIT $3::int) recent), updated_at = NOW()",
    [taskId, JSON.stringify(prepared), Math.max(1, keepLast)],
  );
}

/** Reads the window back, oldest first. */
export async function readRawTurns(pool: Pool, taskId: string): Promise<PersistedTurn[]> {
  const res = await pool.query(
    'SELECT recent_raw_turns_json FROM task_checkpoints WHERE task_id = $1',
    [taskId],
  );
  const raw = res.rows[0]?.['recent_raw_turns_json'];
  return Array.isArray(raw) ? (raw as PersistedTurn[]) : [];
}

/**
 * Folds the oldest turns into `compacted_summary`, keeping the newest `keepLast`.
 *
 * The digest is deterministic — one line per folded turn naming the role, the
 * tool and the first 240 characters. That is what the
 * `[COMPACTED_HISTORY_SUMMARY]` slot consumes, and unlike a model-written
 * summary it cannot invent work that never happened.
 */
export async function compactCheckpointTurns(
  pool: Pool,
  taskId: string,
  keepLast = 10,
): Promise<{ folded: number; kept: number }> {
  const res = await pool.query(
    'SELECT compacted_summary, recent_raw_turns_json FROM task_checkpoints WHERE task_id = $1',
    [taskId],
  );
  const row = res.rows[0] as
    | { compacted_summary: string | null; recent_raw_turns_json: unknown }
    | undefined;
  if (!row) return { folded: 0, kept: 0 };

  const turns = Array.isArray(row.recent_raw_turns_json)
    ? (row.recent_raw_turns_json as PersistedTurn[])
    : [];
  if (turns.length <= keepLast) return { folded: 0, kept: turns.length };

  const taken = turns.slice(0, turns.length - keepLast);
  const kept = turns.slice(turns.length - keepLast);

  const lines: string[] = [];
  for (const turn of taken) {
    const role = String(turn.role ?? '?');
    const tool = turn.toolName ? ' ' + turn.toolName : '';
    const body = String(turn.content ?? '')
      .replace(/\s+/g, ' ')
      .slice(0, 240);
    lines.push(role + tool + ': ' + body);
  }
  const digest = lines.join('\n');
  const previous = row.compacted_summary ?? '';
  const summary = (previous.length > 0 ? previous + '\n' + digest : digest).slice(-12_000);

  await pool.query(
    'UPDATE task_checkpoints SET compacted_summary = $2, recent_raw_turns_json = $3::jsonb, updated_at = NOW() WHERE task_id = $1',
    [taskId, summary, JSON.stringify(kept)],
  );
  return { folded: taken.length, kept: kept.length };
}