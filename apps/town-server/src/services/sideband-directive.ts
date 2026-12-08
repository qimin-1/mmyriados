/**
 * Promotes a correction sent on the read-only channel into a queued directive.
 *
 * SIDEBAND exists so the owner can talk to a busy agent without rewriting the
 * running task's context mid-step (spec §8.1 rule 5). But the owner does not
 * switch channels to say "stop doing X, use Y" — and before this, such a
 * correction was answered politely and then dropped.
 *
 * Queueing it as a `pending_user_directive` keeps the channel read-only while
 * making the instruction land at the next step boundary, which is exactly where
 * the loop reads that column.
 */
import type { Pool } from 'pg';

export interface SidebandDirectiveInput {
  readonly pool: Pool;
  readonly eventQueue: {
    enqueueEvent(
      pool: Pool,
      frame: {
        eventType: string;
        targetAgentId?: string;
        urgent?: boolean;
        priority?: number;
        payload: Record<string, unknown>;
      },
    ): Promise<{ eventId: string | number }>;
  };
  readonly agentId: string;
  readonly taskId: string;
  readonly messageSeq: number;
  readonly text: string;
  readonly signal: { readonly score: number; readonly matchedMarkers: readonly string[] };
  readonly publishVisual: (type: string, payload: Record<string, unknown>) => void;
  /** Injectable for tests; defaults to `crypto.randomUUID`. */
  readonly newId?: () => string;
}

/** Returns true when the directive was queued. Never throws. */
export async function queueSidebandDirective(input: SidebandDirectiveInput): Promise<boolean> {
  try {
    await input.pool.query(
      `INSERT INTO task_checkpoints
         (task_id, step_seq, last_step_idempotency, pending_user_directives)
       VALUES ($1, 0, $2, $3::jsonb)
       ON CONFLICT (task_id) DO UPDATE
       SET pending_user_directives = task_checkpoints.pending_user_directives || $3::jsonb,
           updated_at = NOW()`,
      [
        input.taskId,
        (input.newId ?? (() => crypto.randomUUID()))(),
        JSON.stringify([
          {
            messageSeq: input.messageSeq,
            text: input.text,
            channel: 'SIDEBAND',
            receivedAt: new Date().toISOString(),
          },
        ]),
      ],
    );
    await input.eventQueue.enqueueEvent(input.pool, {
      eventType: 'USER_DIRECTIVE',
      targetAgentId: input.agentId,
      urgent: true,
      priority: 100,
      payload: {
        messageSeq: input.messageSeq,
        taskId: input.taskId,
        directiveText: input.text,
        channel: 'SIDEBAND',
      },
    });
    input.publishVisual('CORRECTION_CAPTURED', {
      agentId: input.agentId,
      channel: 'SIDEBAND',
      score: input.signal.score,
      matchedMarkers: [...input.signal.matchedMarkers],
    });
    return true;
  } catch {
    return false;
  }
}