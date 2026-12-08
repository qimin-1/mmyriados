import { describe, expect, it } from 'vitest';

/**
 * The upstream can emit an empty `delta` carrying `finish_reason: "stop"`
 * *before* the frame that actually holds the content:
 *
 *   data: {"choices":[{"delta":{},"finish_reason":"stop"}]}
 *   data: {"choices":[{"delta":{"reasoning_content":"…"}}]}
 *   data: {"choices":[{"delta":{"content":"你叫老王。"}}]}
 *   data: [DONE]
 *
 * A consumer that stops at the first `finish_reason`, or that trusts a
 * helper's buffered `.text` instead of the deltas it accumulated itself, drops
 * the real answer and stores whatever fallback string it started with. That is
 * exactly how the agent came to reply with its status snapshot for every
 * question even after the prompt had been fixed: tokens were billed, the text
 * was discarded, and the snapshot was persisted as the answer.
 *
 * These tests pin the accumulation rule on the frame sequence above.
 */

interface Frame {
  choices: Array<{
    delta: { content?: string; reasoning_content?: string };
    finish_reason: string | null;
  }>;
}

/** Mirrors the accumulation in `executeChatCompletionStream`. */
function accumulate(frames: Frame[]): { text: string; reasoning: string; finished: boolean } {
  let text = '';
  let reasoning = '';
  let finished = false;
  for (const frame of frames) {
    const delta = frame.choices[0]?.delta ?? {};
    if (delta.content) text += delta.content;
    if (delta.reasoning_content) reasoning += delta.reasoning_content;
    if (frame.choices[0]?.finish_reason) finished = true;
    // Deliberately NOT breaking on `finished`: the content frame may come after.
  }
  return { text, reasoning, finished };
}

const UPSTREAM_ORDER: Frame[] = [
  { choices: [{ delta: {}, finish_reason: 'stop' }] },
  { choices: [{ delta: { reasoning_content: '用户问名字，记忆里叫老王。' }, finish_reason: null }] },
  { choices: [{ delta: { content: '你叫老王。' }, finish_reason: null }] },
];

describe('stream accumulation', () => {
  it('keeps content that arrives after an early finish_reason frame', () => {
    const result = accumulate(UPSTREAM_ORDER);
    expect(result.text).toBe('你叫老王。');
    expect(result.reasoning.length).toBeGreaterThan(0);
    expect(result.finished).toBe(true);
  });

  it('does not treat an empty finish frame as the answer', () => {
    // The first frame alone yields nothing; a consumer that stopped there would
    // persist its fallback string.
    const onlyFinish = accumulate([UPSTREAM_ORDER[0]!]);
    expect(onlyFinish.text).toBe('');
    expect(onlyFinish.finished).toBe(true);
  });

  it('concatenates multiple content frames in order', () => {
    const frames: Frame[] = [
      { choices: [{ delta: { content: '你叫' }, finish_reason: null }] },
      { choices: [{ delta: { content: '老王。' }, finish_reason: null }] },
      { choices: [{ delta: {}, finish_reason: 'stop' }] },
    ];
    expect(accumulate(frames).text).toBe('你叫老王。');
  });
});
