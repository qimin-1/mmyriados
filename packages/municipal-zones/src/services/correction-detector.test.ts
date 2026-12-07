import { describe, expect, it } from 'vitest';
import { detectCorrection, draftCorrectionCard } from './correction-detector.js';

/**
 * The detector gates whether a model gets asked to refine a card, so it must be
 * biased against false positives: ingesting ordinary chat would fill the
 * experience library with noise and pollute the pre-task Top-6 injection.
 */

describe('detectCorrection', () => {
  it('flags an explicit future-behaviour correction', () => {
    const result = detectCorrection('以后回复我的时候不要每次都列一堆选项，直接给建议就行。');
    expect(result.isCorrection).toBe(true);
    expect(result.score).toBeGreaterThanOrEqual(0.6);
    // Intent words match separately: real phrasing spreads them out.
    expect(result.matchedMarkers).toContain('以后');
  });

  it('flags a "remember this" instruction', () => {
    const result = detectCorrection('记住，这个项目的部署路径是 /opt/ai-town-os，别再问我了。');
    expect(result.isCorrection).toBe(true);
  });

  it('ignores ordinary conversation', () => {
    expect(detectCorrection('今天天气不错，出去走走？').isCorrection).toBe(false);
    expect(detectCorrection('帮我看下这个工单进度').isCorrection).toBe(false);
  });

  it('ignores an empty message', () => {
    const result = detectCorrection('   ');
    expect(result.isCorrection).toBe(false);
    expect(result.score).toBe(0);
  });

  it('treats a bare marker without context as too weak to learn from', () => {
    // "不对" alone says nothing about what to do differently.
    const result = detectCorrection('不对');
    expect(result.score).toBeLessThan(0.6);
    expect(result.isCorrection).toBe(false);
  });

  it('does not treat a clarifying question as a correction', () => {
    const result = detectCorrection('这样做是不是不太对？');
    expect(result.isCorrection).toBe(false);
  });

  it('recognises English corrections', () => {
    const result = detectCorrection('Please remember: do not add emoji in the reports.');
    expect(result.isCorrection).toBe(true);
    expect(result.matchedMarkers.length).toBeGreaterThan(0);
  });

  it('raises the score when several markers appear together', () => {
    const single = detectCorrection('不对，重来。');
    const multi = detectCorrection('不对，我说过不要这样，以后要直接给结论，重来。');
    expect(multi.score).toBeGreaterThan(single.score);
  });
});

describe('draftCorrectionCard', () => {
  it('produces all three card fields with the zone and role in the scenario', () => {
    const card = draftCorrectionCard('以后不要每次都列选项', {
      agentRole: 'ZONE_MANAGER',
      zoneId: 'zone.citadel',
    });
    expect(card.whenScenario).toContain('zone.citadel');
    expect(card.whenScenario).toContain('ZONE_MANAGER');
    expect(card.pitfallWarning).toContain('不要每次都列选项');
    expect(card.provenSolution.length).toBeGreaterThan(0);
  });

  it('caps very long messages so one rant cannot blow the 180-token card budget', () => {
    const card = draftCorrectionCard('不对。' + '很长的说明'.repeat(400), {
      agentRole: 'MAYOR',
      zoneId: 'zone.citadel',
    });
    expect(card.pitfallWarning.length).toBeLessThanOrEqual(200);
    expect(card.provenSolution.length).toBeLessThanOrEqual(220);
  });
});
