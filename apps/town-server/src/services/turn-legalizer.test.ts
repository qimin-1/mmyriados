/**
 * A repair that failed must not be restarted, and a task must not wait for itself.
 *
 * Four defects around one live symptom: task 8249e057 revived 96 times with 82
 * `ZONE_JOB_FINISHED` events, every revival ending in the same upstream 400, while
 * `foundry-architect` held it in VERIFY_PENDING and `e1048e48` waited on itself.
 *
 *   * `heal()` emitted `HEAL_L2_RESTART` before testing whether the task was even
 *     allowed a rework, so an isolated task was put back in the queue;
 *   * the dispatcher's revive was unconditional, so an event already in flight could
 *     resurrect a terminal task even after the first fix;
 *   * the sliding window could start a history with an orphan `tool` message, which
 *     every OpenAI-compatible gateway rejects with a bare 400;
 *   * `register_async_job` accepted the caller's own task id as the thing to wait for.
 */
import { describe, expect, it } from 'vitest';

import { legalizeTurns, ensureReasoningField } from './turn-legalizer.js';

describe('legalising a replayed turn history', () => {
  it('drops a leading tool message whose call was cut off by the window', () => {
    const turns = [
      { role: 'tool', toolCallId: 'call-gone', content: 'result of a trimmed call' },
      { role: 'assistant', content: 'next step' },
      { role: 'user', content: 'carry on' },
    ];

    const out = legalizeTurns(turns);

    // The first turn is unusable: nothing above it declared `call-gone`.
    expect(out).toHaveLength(2);
    expect(out[0]?.role).toBe('assistant');
  });

  it('keeps a well-paired prefix intact', () => {
    const turns = [
      { role: 'assistant', content: '', tool_calls: [{ id: 'call-1' }] },
      { role: 'tool', toolCallId: 'call-1', content: 'ok' },
      { role: 'assistant', content: 'done' },
    ];

    expect(legalizeTurns(turns)).toHaveLength(3);
  });

  it('drops an assistant declaration whose answers were cut off', () => {
    const turns = [
      { role: 'user', content: 'go' },
      // Declared, but the window ends before any `tool` answer arrives.
      { role: 'assistant', content: '', tool_calls: [{ id: 'call-2' }] },
    ];

    const out = legalizeTurns(turns);
    // Keeping it would make the provider reject the *next* request, one hop later
    // than the cause — worse than dropping it here.
    expect(out.map((t) => t.role)).toEqual(['user']);
  });

  it('removes a dangling tool answer that no assistant turn declares', () => {
    const turns = [
      { role: 'user', content: 'go' },
      { role: 'tool', toolCallId: 'call-unknown', content: 'stray' },
      { role: 'assistant', content: 'ok' },
    ];

    const out = legalizeTurns(turns);
    // The stray answer is skipped; the prefix from the user turn is still valid.
    expect(out.some((t) => t.role === 'tool')).toBe(false);
    expect(out[0]?.role).toBe('user');
  });

  it('fills reasoning_content on tool-calling assistant turns only', () => {
    const turns = [
      { role: 'assistant', content: '', tool_calls: [{ id: 'call-1' }] },
      { role: 'tool', toolCallId: 'call-1', content: 'ok' },
      { role: 'assistant', content: 'plain answer' },
    ];

    const out = ensureReasoningField(turns);

    // Strict gateways expect the field once a turn carries calls.
    expect((out[0] as { reasoning_content?: string }).reasoning_content).toBe('');
    // A turn with no calls is left exactly as it was.
    expect('reasoning_content' in (out[2] as object)).toBe(false);
  });
});
