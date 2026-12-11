/**
 * Makes a turn history legal before it is sent to a model.
 *
 * The 50-turn sliding window truncates by count, so it can cut between an
 * `assistant(tool_calls)` turn and the `tool` results that answer it. What survives is a
 * `tool` message whose call has no declaration anywhere above it, and every
 * OpenAI-compatible gateway rejects the whole request for that with a bare
 * `400 Invalid request`. Measured on the live database: one checkpoint whose first turn
 * was an orphan `tool`, and task 8249e057 looping on upstream 400s.
 *
 * Three rules, all about pairing rather than content:
 *
 *   * a `tool` message is kept only when an `assistant` turn above it declared its
 *     `toolCallId` — otherwise nothing can answer it and it is dropped;
 *   * an `assistant` turn that declares calls with no `tool` answer below it is dropped
 *     too. Some gateways accept it; the strict ones reject the *next* request, which is
 *     worse because the failure surfaces one hop later than the cause;
 *   * a surviving `tool` never sits at the head, because a history cannot start with an
 *     answer.
 */

/** The minimal shape this module reasons about. */
export interface LegalizableTurn {
  readonly role: string;
  readonly content?: string | null;
  readonly tool_calls?: readonly { readonly id?: string }[];
  readonly toolCallId?: string;
}

/** The tool-call ids an assistant turn declares. */
function declaredBy(turn: LegalizableTurn | undefined): string[] {
  if (!turn || turn.role !== 'assistant') return [];
  return (turn.tool_calls ?? [])
    .map((call) => call.id)
    .filter((id): id is string => typeof id === 'string' && id.length > 0);
}

/** The tool-call ids an assistant turn answers (a `tool` turn has at most one). */
function answeredBy(turn: LegalizableTurn | undefined): string[] {
  if (!turn || turn.role !== 'tool') return [];
  return typeof turn.toolCallId === 'string' && turn.toolCallId.length > 0
    ? [turn.toolCallId]
    : [];
}

/**
 * Returns the longest well-paired suffix of a turn list.
 *
 * A suffix rather than a filter: removing a declaration in the middle would orphan the
 * answers below it, so the scan drops everything up to the first point where pairing
 * holds. After a window cut the damage is always at the head, which is what this
 * targets.
 */
export function legalizeTurns<T extends LegalizableTurn>(turns: readonly T[]): T[] {
  if (turns.length === 0) return [];

  /*
   * Pass 1: find the first index from which no `tool` turn is orphaned.
   *
   * A `tool` turn is valid only when an assistant turn BEFORE it declared its id, so the
   * scan keeps the set of declarations seen so far and treats an answer that matches
   * nothing as damage. Everything up to and including such an answer is unusable as a
   * prefix, because the declaration it needed was already cut away.
   */
  /*
   * Pass 1 removes orphaned ANSWERS, not everything before them.
   *
   * The first version tracked a `start` index and reset it to `i + 1` when an orphan was
   * found, which also threw away the user turn and the assistant turns above it — turns
   * that were perfectly usable. What is unusable is the orphan itself.
   */
  const keptList: T[] = [];
  const seen = new Set<string>();
  for (const turn of turns) {
    if (!turn) continue;
    const declared = declaredBy(turn);
    if (declared.length > 0) {
      for (const id of declared) seen.add(id);
      keptList.push(turn);
      continue;
    }
    const answers = answeredBy(turn);
    if (answers.length === 0) {
      keptList.push(turn);
      continue;
    }
    // An answer nothing declared cannot be replayed; skip just this turn.
    if (answers.every((id) => seen.has(id))) keptList.push(turn);
  }

  const kept = keptList;

  /*
   * Pass 2: drop assistant declarations whose answers are missing below them.
   *
   * The tail edge produces this: a window that ends right after `assistant(tool_calls)`
   * leaves a declaration with nothing answering it.
   */
  const answeredBelow = new Set<string>();
  for (const turn of kept) {
    for (const id of answeredBy(turn)) answeredBelow.add(id);
  }

  const out: T[] = [];
  const declaredSoFar = new Set<string>();
  for (let i = 0; i < kept.length; i += 1) {
    const turn = kept[i];
    if (!turn) continue;

    const declared = declaredBy(turn);
    if (declared.length > 0) {
      const complete = declared.every((id) => answeredBelow.has(id));
      if (!complete) {
        // Its answers were trimmed away. Keeping it would break the NEXT request,
        // which surfaces one hop later than the cause.
        continue;
      }
      for (const id of declared) declaredSoFar.add(id);
      out.push(turn);
      continue;
    }

    const answers = answeredBy(turn);
    if (answers.length > 0) {
      // Valid only if the declaration survived pass 2 above.
      const stillDeclared = answers.every((id) => declaredSoFar.has(id));
      if (!stillDeclared) continue;
    }
    out.push(turn);
  }

  // A history cannot start with an answer.
  let head = 0;
  while (head < out.length && out[head]?.role === 'tool') head += 1;
  return head > 0 ? out.slice(head) : out;
}

/**
 * Adds an empty `reasoning_content` to assistant turns that declare tool calls without
 * one.
 *
 * A thinking model's replay path expects the field when the turn carries calls; the
 * store has turns written before that field was recorded (ordinals 24 and 35 in the
 * failing checkpoint). An explicit empty string is the shape the provider accepts — it
 * says "no reasoning was kept" rather than leaving the field's meaning undefined.
 *
 * Returns new objects; the input is not mutated.
 */
export function ensureReasoningField<T extends LegalizableTurn>(
  turns: readonly T[],
): (T & { reasoning_content?: string })[] {
  return turns.map((turn) => {
    if (turn.role !== 'assistant' || (turn.tool_calls?.length ?? 0) === 0) return turn;
    if (typeof (turn as { reasoning_content?: unknown }).reasoning_content === 'string') {
      return turn;
    }
    return { ...turn, reasoning_content: '' };
  });
}
