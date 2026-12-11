/**
 * Gap 8 — step ceiling, orb routing, pulse numbers and the repeat breaker.
 *
 * Four separate defects, all measured in the loop:
 *
 *   * `MAX_STEPS = 8` was a literal, so a task needing nine hops failed and a trivial one
 *     was still allowed eight;
 *   * `TOOL_CALL` mapped `from` and `to` to the same zone, making every tool orb's bezier
 *     zero-length;
 *   * the thinking pulse wrote `reasoningTokensDelta: 0, rateTps: 0` — the console drew a
 *     flat line for a model that was visibly thinking;
 *   * nothing noticed a model re-asking for the call it just made, so a stuck run burned
 *     the whole step budget producing identical output.
 */
import { describe, expect, it } from 'vitest';

import {
  DEFAULT_MAX_STEPS,
  HARD_MAX_STEPS,
  MIN_STEPS,
  RepeatedCallBreaker,
  TokenRateWindow,
  resolveMaxSteps,
  toolCallRoute,
} from './loop-guards.js';

describe('the step ceiling', () => {
  it('is not the old literal 8', () => {
    // The defect was a constant; the default is now a config value inside the range.
    expect(resolveMaxSteps({})).toBe(DEFAULT_MAX_STEPS);
    expect(resolveMaxSteps({})).toBeGreaterThan(8);
  });

  it('clamps a configured value into the spec range', () => {
    expect(resolveMaxSteps({ configured: 1 })).toBe(MIN_STEPS);
    expect(resolveMaxSteps({ configured: 999 })).toBe(HARD_MAX_STEPS);
    expect(resolveMaxSteps({ configured: 12 })).toBe(12);
  });

  it('raises the ceiling for a task with a large token allowance', () => {
    const small = resolveMaxSteps({ tokenBudget: 20_000 });
    const large = resolveMaxSteps({ tokenBudget: 400_000 });
    expect(large).toBeGreaterThan(small);
    expect(large).toBeLessThanOrEqual(HARD_MAX_STEPS);
  });

  it('lets a task-level limit win over config', () => {
    expect(resolveMaxSteps({ configured: 20, taskStepLimit: 10 })).toBe(10);
  });

  it('ignores a nonsense value rather than producing zero steps', () => {
    for (const value of [0, -5, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(resolveMaxSteps({ configured: value })).toBeGreaterThanOrEqual(MIN_STEPS);
    }
  });
});

describe('the tool-call orb route', () => {
  it('never returns the same zone for both ends of a kernel tool', () => {
    for (const tool of [
      'peek_town_context',
      'read_log_slice',
      'dispatch_task',
      'save_depot_artifact',
      'browse_archive_tree',
      'borrow_skill',
      'request_human_screen_assist',
      'inspect_workspace_diff',
    ]) {
      const route = toolCallRoute({ toolName: tool, targetZoneId: 'zone.a' });
      expect(route.from, tool).not.toBe(route.to);
    }
  });

  it('starts where the agent stands and lands where the tool lives', () => {
    expect(
      toolCallRoute({
        toolName: 'save_depot_artifact',
        targetZoneId: 'zone.a',
        agentZoneId: 'zone.a',
      }),
    ).toEqual({ from: 'zone.a', to: 'zone.depot' });

    expect(toolCallRoute({ toolName: 'peek_town_context', targetZoneId: 'zone.a' })).toEqual({
      from: 'zone.a',
      to: 'zone.citadel',
    });
  });

  it('does not collapse to a point when the agent stands in the target zone', () => {
    // Measured before the fix: the last branch returned `to: input.targetZoneId` either way,
    // so a zone business tool still produced a zero-length bezier.
    const route = toolCallRoute({
      toolName: 'text_stats',
      targetZoneId: 'zone.citadel',
      agentZoneId: 'zone.citadel',
    });
    expect(route.from).toBe('zone.citadel');
    expect(route.to).not.toBe(route.from);
  });

  it('uses the agent’s own zone when it differs from the task’s', () => {
    const route = toolCallRoute({
      toolName: 'borrow_skill',
      targetZoneId: 'zone.a',
      agentZoneId: 'zone.b',
    });
    expect(route.from).toBe('zone.b');
    expect(route.to).toBe('zone.library');
  });
});

describe('the token rate window', () => {
  it('is zero before any tokens', () => {
    expect(new TokenRateWindow(5_000, () => 1_000).record(0)).toBe(0);
  });

  it('reports tokens per second over the window, not per frame', () => {
    let now = 0;
    const window = new TokenRateWindow(5_000, () => now);
    window.record(100, 0);
    now = 2_000;
    window.record(100, 2_000);
    // 200 tokens over 2s = 100/s, not 100 tokens for the 2s frame alone.
    expect(window.record(0, 2_000)).toBe(100);
  });

  it('drops samples older than the window', () => {
    let now = 0;
    const window = new TokenRateWindow(1_000, () => now);
    window.record(1_000, 0);
    now = 5_000;
    // The only sample is outside the window, so the rate falls back to zero input.
    expect(window.record(0, 5_000)).toBe(0);
  });

  it('ignores a negative or NaN delta', () => {
    let now = 0;
    const window = new TokenRateWindow(5_000, () => now);
    expect(window.record(-50, 0)).toBe(0);
    now = 100;
    expect(window.record(Number.NaN, 100)).toBe(0);
  });
});

describe('the repeated-call breaker', () => {
  it('does nothing for a first call', () => {
    const breaker = new RepeatedCallBreaker(3);
    expect(breaker.observe([{ name: 'peek_town_context', args: '{}' }])).toBe('continue');
  });

  it('warns at the third identical call', () => {
    const breaker = new RepeatedCallBreaker(3);
    const call = [{ name: 'peek_town_context', args: '{"scope":"all"}' }];
    expect(breaker.observe(call)).toBe('continue');
    expect(breaker.observe(call)).toBe('continue');
    expect(breaker.observe(call)).toBe('warn');
  });

  it('stops at the fourth identical call', () => {
    const breaker = new RepeatedCallBreaker(3);
    const call = [{ name: 'peek_town_context', args: '{"scope":"all"}' }];
    breaker.observe(call);
    breaker.observe(call);
    breaker.observe(call);
    expect(breaker.observe(call)).toBe('stop');
    expect(breaker.count).toBe(4);
  });

  it('treats the same arguments in a different key order as the same call', () => {
    // A model that re-serialises its arguments is still repeating itself.
    const breaker = new RepeatedCallBreaker(3);
    expect(breaker.observe([{ name: 'x', args: '{"a":1,"b":2}' }])).toBe('continue');
    expect(breaker.observe([{ name: 'x', args: '{"a":1,"b":2}' }])).toBe('continue');
    expect(breaker.observe([{ name: 'x', args: '{"b":2,"a":1}' }])).toBe('warn');
  });

  it('does not trip on different arguments, which is a real retry', () => {
    const breaker = new RepeatedCallBreaker(3);
    expect(breaker.observe([{ name: 'x', args: '{"page":1}' }])).toBe('continue');
    expect(breaker.observe([{ name: 'x', args: '{"page":2}' }])).toBe('continue');
    expect(breaker.observe([{ name: 'x', args: '{"page":3}' }])).toBe('continue');
  });

  it('resets after a hop that made no calls, because the model answered', () => {
    const breaker = new RepeatedCallBreaker(3);
    const call = [{ name: 'x', args: '{}' }];
    breaker.observe(call);
    breaker.observe(call);
    breaker.observe([]);
    expect(breaker.observe(call)).toBe('continue');
  });

  it('does not trip on a hop with two different calls repeated once', () => {
    const breaker = new RepeatedCallBreaker(3);
    const pair = [
      { name: 'a', args: '{}' },
      { name: 'b', args: '{}' },
    ];
    expect(breaker.observe(pair)).toBe('continue');
    expect(breaker.observe(pair)).toBe('continue');
    expect(breaker.observe(pair)).toBe('warn');
  });
});
