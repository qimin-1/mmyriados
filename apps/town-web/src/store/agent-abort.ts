/**
 * The emergency-abort action, split out of `townStore` for the 800-line rail.
 *
 * It is one request plus two pieces of local state, and it touches nothing else in
 * the store — which is exactly the shape that belongs in its own module.
 *
 * The store hands in two callbacks rather than its own `set`/`get`: zustand's setter
 * is overloaded against the *whole* store type, so narrowing it to this module's
 * fields is not expressible without a cast, and the cast is what would let a wrong
 * state key compile.
 */
import { townApi } from '../api/client';

export interface AbortAgentHooks {
  /** Marks the agent's chat bucket as no longer sending, after an abort. */
  readonly markChatStopped: (agentId: string, stageText: string) => void;
  readonly toast: (toast: {
    title: string;
    message: string;
    level: 'info' | 'warning' | 'error';
  }) => void;
}

/**
 * Aborts the agent's current step and clears its sending flag.
 *
 * The flag edit matters: a streaming reply leaves `sending: true`, and without this
 * the composer keeps its spinner after the turn was killed, which reads as "the
 * abort did nothing".
 */
/**
 * The `chatByAgent` patch that clears the sending flag for one agent.
 *
 * Returns a bare record rather than a `Partial<TownStoreState>`: the caller spreads it
 * into its own `set`, so this module never needs the store's full type — which is what
 * made the previous signature unsatisfiable without a cast.
 */
export function abortChatPatch<B extends { sending: boolean; stageText: string }>(
  chatByAgent: Record<string, B>,
  agentId: string,
  stageText: string,
  blank: B,
): Record<string, B> {
  const existing = chatByAgent[agentId] ?? blank;
  return { ...chatByAgent, [agentId]: { ...existing, sending: false, stageText } };
}

export async function abortAgentExecution(
  hooks: AbortAgentHooks,
  agentId: string,
): Promise<void> {
  try {
    await townApi.abortAgent(agentId);
    hooks.markChatStopped(agentId, '已发送紧急中断信号');
    hooks.toast({
      title: '已紧急中断',
      message: `${agentId} 当前执行步已中止`,
      level: 'warning',
    });
  } catch (err) {
    hooks.toast({
      title: '中断请求失败',
      message: err instanceof Error ? err.message : '失败',
      level: 'error',
    });
  }
}
