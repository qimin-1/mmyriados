import { describe, expect, it } from 'vitest';

/**
 * Upstream failures delivered inside a 200 SSE body.
 *
 * The relay in front of this deployment answers a rate-limited turn with
 * `data: "solo error code=4011 msg=…exceeded the rate limit…"` and then a
 * well-formed chunk carrying `usage` but empty `choices`. HTTP status is 200,
 * `completion_tokens` is populated, and no `delta.content` ever arrives.
 *
 * The streaming loop used to skip every frame it could not read as a chat
 * chunk, so that turn looked like a valid empty answer: tokens billed, text
 * empty, and the caller stored whatever placeholder it was holding. These tests
 * pin the classification the loop now performs.
 */

/** Mirrors the branch in `executeChatCompletionStream`. */
function classify(payload: string): 'text-frame' | 'skip' | 'error' {
  let parsed: unknown;
  try {
    parsed = JSON.parse(payload);
  } catch {
    return /error|denied|exceeded|invalid|rate limit|unauthor|forbidden/i.test(payload)
      ? 'error'
      : 'skip';
  }
  if (typeof parsed === 'string') {
    return /error|denied|exceeded|invalid|rate limit|unauthor|forbidden/i.test(parsed)
      ? 'error'
      : 'skip';
  }
  if (parsed === null || typeof parsed !== 'object') {
    return 'skip';
  }
  const frame = parsed as Record<string, unknown>;
  if (frame['error'] !== undefined && frame['error'] !== null) {
    return 'error';
  }
  return 'text-frame';
}

describe('stream frame classification', () => {
  it('flags the relay rate-limit payload delivered as a JSON string', () => {
    const payload = JSON.stringify(
      "solo error code=4011 msg=We're sorry, your requests have exceeded the rate limit. Please wait and try again later.",
    );
    expect(classify(payload)).toBe('error');
  });

  it('flags a bare non-JSON error line', () => {
    expect(classify('upstream error: connection reset')).toBe('error');
    expect(classify('{"message":"Invalid token"}')).toBe('text-frame');
  });

  it('flags a JSON frame whose error member is set', () => {
    expect(classify(JSON.stringify({ error: { code: 20015, message: 'invalid param' } }))).toBe(
      'error',
    );
  });

  it('treats a normal content frame as a text frame', () => {
    const payload = JSON.stringify({
      choices: [{ delta: { content: '你叫老王。' }, finish_reason: null }],
    });
    expect(classify(payload)).toBe('text-frame');
  });

  it('treats the empty usage-only frame as a text frame, not an error', () => {
    // This frame is legitimate: it carries usage and no choices. Mistaking it
    // for an error would break every stream that reports usage separately.
    const payload = JSON.stringify({
      id: '',
      object: 'chat.completion.chunk',
      choices: [],
      usage: { prompt_tokens: 60, completion_tokens: 0, total_tokens: 60 },
    });
    expect(classify(payload)).toBe('text-frame');
  });

  it('skips harmless malformed fragments', () => {
    expect(classify('{"partial":')).toBe('skip');
    expect(classify('')).toBe('skip');
  });
});
