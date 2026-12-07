/**
 * Correction detector: which chat messages are owner corrections worth learning
 * from (spec 8.3 item 11).
 *
 * Chain 11 says "a correction of any AI preference during chat is auto-copied to
 * the experience room, sanitized, and refined into a preference card". Copying
 * *every* directive would poison the library — most chat is not a correction.
 *
 * Deterministic on purpose: this decides whether a model gets called to refine
 * something, so it must be cheap and predictable.
 */

export interface CorrectionSignal {
  readonly isCorrection: boolean;
  /** 0..1; only >= threshold is auto-ingested by the caller. */
  readonly score: number;
  readonly matchedMarkers: readonly string[];
}

/** Negative-feedback markers, Chinese and English. */
const CORRECTION_MARKERS: readonly string[] = [
  '不对',
  '错了',
  '不是这样',
  '别这样',
  '不要这样',
  // Intent words are listed separately: real corrections spread the phrase out
  // ("以后回复我的时候不要…"), so a contiguous "以后不要" would miss them.
  '以后',
  '下次',
  '记住',
  '我说过',
  '你又',
  '怎么又',
  '应该',
  '不应该',
  '改成',
  '换成',
  '别用',
  '不要用',
  '太啰嗦',
  '太慢',
  '太贵',
  '重来',
  '重新做',
  'wrong',
  'incorrect',
  "that's not",
  'do not',
  "don't do",
  'next time',
  'remember',
  'should have',
  'stop doing',
];

/** Phrases that look like corrections but are just conversational. */
const NEGATIVE_MARKERS: readonly string[] = [
  '是不是',
  '对不对',
  '好不好',
  '行不行',
  '吗？',
  '吗?',
];

/**
 * Score a message for "this is the owner correcting the AI".
 *
 * Two signals raise it: an explicit correction marker, and the message being
 * long enough to contain a reason (a bare "不对" alone does not tell us what to
 * learn, so it is not worth a card).
 */
export function detectCorrection(message: string): CorrectionSignal {
  const text = message.trim();
  if (text.length === 0) {
    return { isCorrection: false, score: 0, matchedMarkers: [] };
  }

  const lower = text.toLowerCase();
  const matched = CORRECTION_MARKERS.filter((m) => lower.includes(m.toLowerCase()));

  // A question using a soft marker is the owner asking, not telling.
  const looksLikeQuestion = NEGATIVE_MARKERS.some((m) => lower.includes(m.toLowerCase()));
  if (matched.length === 0) {
    return { isCorrection: false, score: 0, matchedMarkers: [] };
  }

  let score = 0.5 + Math.min(0.3, matched.length * 0.1);
  // Too short to say what to do differently: a card would be pure noise.
  if (text.length < 10) score -= 0.25;
  // Enough content to extract "when / pitfall / solution" from.
  else if (text.length >= 20) score += 0.15;
  // Explicit future-behaviour phrasing is the strongest signal.
  if (matched.some((m) => m === '以后' || m === '下次' || m === '记住')) {
    score += 0.15;
  }
  if (looksLikeQuestion) score -= 0.35;

  return {
    isCorrection: score >= 0.6,
    score: Math.max(0, Math.min(1, score)),
    matchedMarkers: matched,
  };
}

/**
 * Splits a correction into the three card fields without a model call.
 *
 * This is the fallback used when the refining model is unavailable: a crude but
 * honest split beats dropping the correction on the floor, and the card is
 * marked NEEDS_REVIEW by the caller so a human can sharpen it.
 */
export function draftCorrectionCard(
  message: string,
  context: { agentRole: string; zoneId: string },
): { whenScenario: string; pitfallWarning: string; provenSolution: string } {
  const text = message.trim();
  return {
    whenScenario: `在 ${context.zoneId} 以 ${context.agentRole} 身份与主人对话时`,
    pitfallWarning: text.slice(0, 200),
    provenSolution: `遵循主人的纠正：${text.slice(0, 200)}`,
  };
}
