/**
 * The resolution ladder and the frame watchdog.
 *
 * These are the two pieces that decide how sharp the scene is, and both are pure functions, so
 * they can be tested without a GPU. The regression they guard is specific: the pixel ratio was
 * once capped at 1 for the low tier, which on a 3× phone drew the town at a third of the screen's
 * resolution and the compositor stretched it — the blur the user reported.
 */
import { describe, expect, it } from 'vitest';

import {
  FRAME_BUDGET_MS,
  pixelRatioLadder,
  stepResolution,
  type FrameHealth,
} from '../apps/town-web/src/scene3d/quality';

describe('pixelRatioLadder', () => {
  it('starts at the device ratio on a phone with a 3x screen', () => {
    // The bug: this used to start at 1. A 3x screen needs a 3x buffer.
    expect(pixelRatioLadder(3, 2)[0]).toBe(2);
  });

  it('starts at the device ratio on a 2x tablet', () => {
    expect(pixelRatioLadder(2, 2.5)[0]).toBe(2);
  });

  it('never starts below the device ratio unless the cap is lower', () => {
    expect(pixelRatioLadder(1.5, 2)[0]).toBe(1.5);
  });

  it('steps down in 0.25s and never below 1.25', () => {
    const ladder = pixelRatioLadder(3, 2);
    for (let i = 1; i < ladder.length; i += 1) expect(ladder[i]!).toBeLessThan(ladder[i - 1]!);
    expect(Math.min(...ladder)).toBeGreaterThanOrEqual(1.25);
  });

  it('handles a device ratio under the floor', () => {
    expect(pixelRatioLadder(1, 2)).toEqual([1.25]);
  });
});

describe('stepResolution', () => {
  const ladder = [2, 1.75, 1.5, 1.25];
  const fresh = (): FrameHealth => ({ strikes: 0, ratio: 2, step: 0 });

  it('holds the ratio on a frame inside the budget', () => {
    const out = stepResolution(fresh(), FRAME_BUDGET_MS - 5, ladder);
    expect(out.ratio).toBe(2);
    expect(out.strikes).toBe(0);
  });

  it('does not step on a single late frame', () => {
    // One slow frame is a texture upload or a GC pause, not a slow device.
    const out = stepResolution(fresh(), FRAME_BUDGET_MS + 20, ladder);
    expect(out.ratio).toBe(2);
    expect(out.strikes).toBe(1);
  });

  it('steps down on two consecutive late frames', () => {
    const once = stepResolution(fresh(), 100, ladder);
    const twice = stepResolution(once, 100, ladder);
    expect(twice.ratio).toBe(1.75);
    expect(twice.step).toBe(1);
    // The strike counter resets so the next step also needs two late frames.
    expect(twice.strikes).toBe(0);
  });

  it('forgets a lone late frame after a good one', () => {
    const once = stepResolution(fresh(), 100, ladder);
    const good = stepResolution(once, 10, ladder);
    expect(good.strikes).toBe(0);
    expect(good.ratio).toBe(2);
  });

  it('stops at the bottom of the ladder instead of going to zero', () => {
    let h = fresh();
    for (let i = 0; i < 20; i += 1) h = stepResolution(h, 200, ladder);
    expect(h.ratio).toBe(1.25);
  });

  it('never steps back up, so the resolution cannot oscillate', () => {
    let h = stepResolution(fresh(), 100, ladder);
    h = stepResolution(h, 100, ladder);
    for (let i = 0; i < 10; i += 1) h = stepResolution(h, 5, ladder);
    expect(h.ratio).toBe(1.75);
  });
});
