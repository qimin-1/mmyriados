/**
 * Message-list merge for a chat send. Kept out of the store: it is pure.
 */
import type { AgentChatMessage } from '../types/town';

/**
 * Merges the optimistic send result with whatever the socket already delivered.
 * `CHAT_DONE` usually arrives before the POST returns, so a blind push rendered the
 * reply twice and put the user turn after its own answer. Ordered by `message_seq`.
 */
export function mergeChatSend(
  current: AgentChatMessage[],
  input: {
    optimisticSeq: number;
    optimisticMsg: AgentChatMessage;
    userMessage?: AgentChatMessage | null;
    replyMessage?: AgentChatMessage | null;
  },
): AgentChatMessage[] {
  const filtered = current.filter((m) => m.message_seq !== input.optimisticSeq);
  const seen = new Set(filtered.map((m) => m.message_seq));
  const next = [...filtered];
  const push = (msg: AgentChatMessage): void => {
    if (seen.has(msg.message_seq)) return;
    next.push(msg);
    seen.add(msg.message_seq);
  };
  if (input.userMessage) push(input.userMessage);
  else next.push(input.optimisticMsg);
  if (input.replyMessage) push(input.replyMessage);
  next.sort((a, b) => a.message_seq - b.message_seq);
  return next;
}
