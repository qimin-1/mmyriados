/**
 * The per-task soft budget must stop a task mid-flight, not at settle.
 *
 * `bufferExhausted` is the whole rule, so it is asserted directly: a task that
 * has spent its limit is done, an unbounded task (limit 0) never is, and the
 * boundary itself counts as spent.
 */
import { describe, expect, it } from 'vitest';

import { budgetExhausted } from './executor-loop.js';

describe('budgetExhausted (spec §5.3)', () => {
  it('treats reaching the limit as spent', () => {
    expect(budgetExhausted(150_000, 150_000)).toBe(true);
    expect(budgetExhausted(150_001, 150_000)).toBe(true);
  });

  it('leaves room below the limit', () => {
    expect(budgetExhausted(149_999, 150_000)).toBe(false);
    expect(budgetExhausted(0, 150_000)).toBe(false);
  });

  it('reads a zero or missing limit as unbounded', () => {
    expect(budgetExhausted(9_999_999, 0)).toBe(false);
    expect(budgetExhausted(9_999_999, Number.NaN)).toBe(false);
  });

  it('applies the foundry ceiling as well', () => {
    expect(budgetExhausted(499_999, 500_000)).toBe(false);
    expect(budgetExhausted(500_000, 500_000)).toBe(true);
  });
});
