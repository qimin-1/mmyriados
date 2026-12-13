/**
 * The chat transcript merge: a reply the socket already delivered must not render
 * twice, and the user turn must stay above its own answer.
 */
import { describe, expect, it } from 'vitest';

import { mergeChatSend } from './merge-chat-send.js';

const msg = (seq: number, content: string) => ({ message_seq: seq, content }) as never;
const seqs = (list: unknown[]) => list.map((m) => (m as { message_seq: number }).message_seq);

describe('mergeChatSend', () => {
  it('does not duplicate a reply the socket already delivered', () => {
    const reply = msg(2, 'reply');
    const merged = mergeChatSend([msg(1, 'user'), reply], {
      optimisticSeq: -1,
      optimisticMsg: msg(-1, 'temp'),
      userMessage: msg(1, 'user'),
      replyMessage: reply,
    });
    expect(seqs(merged)).toEqual([1, 2]);
  });

  it('orders the user turn before its reply', () => {
    const merged = mergeChatSend([], {
      optimisticSeq: -1,
      optimisticMsg: msg(-1, 'temp'),
      userMessage: msg(5, 'user'),
      replyMessage: msg(4, 'reply'),
    });
    expect(seqs(merged)).toEqual([4, 5]);
  });

  it('drops the optimistic row once the real one arrives', () => {
    const merged = mergeChatSend([msg(-1, 'temp')], {
      optimisticSeq: -1,
      optimisticMsg: msg(-1, 'temp'),
      userMessage: msg(1, 'user'),
      replyMessage: null,
    });
    expect(seqs(merged)).not.toContain(-1);
  });
});
