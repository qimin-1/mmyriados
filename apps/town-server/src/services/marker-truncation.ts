/**
 * Detects a tool call that was cut off mid-marker.
 *
 * When a hop runs out of tokens inside a DSML block, the marker never closes:
 * `recoverToolCalls` correctly finds no complete call, and the loop sees an
 * ordinary reply that happens to contain markup. That is indistinguishable from
 * "the model decided not to call a tool", so the step silently goes nowhere.
 *
 * Counting matters: `String.prototype.match` only returns every hit when the
 * regex carries the `g` flag, so the counters below are built with it.
 */

/** Pipe in either width, matching marker-tool-calls.ts. */
const PIPE = '[|\\uFF5C]';

const OPEN_SOURCE = '<' + PIPE + '+\\s*DSML\\s*' + PIPE + '+\\s*invoke\\s+name="';
const CLOSE_SOURCE = '</' + PIPE + '+\\s*DSML\\s*' + PIPE + '+\\s*invoke\\s*>';

const OPEN_TEST = new RegExp(OPEN_SOURCE, 'i');
const OPEN_ALL = new RegExp(OPEN_SOURCE, 'gi');
const CLOSE_ALL = new RegExp(CLOSE_SOURCE, 'gi');

/**
 * True when the text opens more invokes than it closes.
 *
 * A well-formed call has equal counts; plain prose has none of either. Only an
 * excess of openings means the tail was cut off.
 */
export function looksTruncatedToolCall(text: string): boolean {
  if (!text) return false;
  if (!OPEN_TEST.test(text)) return false;
  const opens = text.match(OPEN_ALL)?.length ?? 0;
  const closes = text.match(CLOSE_ALL)?.length ?? 0;
  return opens > closes;
}

/**
 * Removes a trailing unterminated invoke so the visible reply is not markup.
 *
 * Everything from the last opening marker onward is dropped; whatever the model
 * wrote before it still reaches the owner.
 */
export function dropTruncatedTail(text: string): string {
  if (!text) return '';
  const index = text.search(OPEN_TEST);
  if (index < 0) return text;
  return text.slice(0, index).trim();
}
