/**
 * A correction sent on the read-only chat channel must still reach the task.
 *
 * The failure this guards is quiet: the agent answers politely, nothing is
 * queued, and the running task keeps doing the thing the owner just corrected.
 */
import { describe, expect, it, vi } from 'vitest';

import { queueSidebandDirective } from './sideband-directive.js';

function makePool(query = vi.fn().mockResolvedValue({ rows: [], rowCount: 1 })) {
  return { query };
}

describe('queueSidebandDirective', () => {
  it('appends the directive to the checkpoint and enqueues an urgent event', async () => {
    const query = vi.fn().mockResolvedValue({ rows: [], rowCount: 1 });
    const enqueueEvent = vi.fn().mockResolvedValue({ eventId: 7 });
    const publishVisual = vi.fn();

    const queued = await queueSidebandDirective({
      pool: makePool(query) as never,
      eventQueue: { enqueueEvent } as never,
      agentId: 'agent-1',
      taskId: 'task-1',
      messageSeq: 42,
      text: '不要再用旧接口了，改成 v2',
      signal: { score: 0.75, matchedMarkers: ['不要', '改成'] },
      publishVisual,
      newId: () => '11111111-1111-1111-1111-111111111111',
    });

    expect(queued).toBe(true);
    expect(query).toHaveBeenCalledTimes(1);
    const sql = String(query.mock.calls[0]?.[0] ?? '');
    expect(sql).toContain('pending_user_directives');
    const params = query.mock.calls[0]?.[1] as unknown[];
    expect(params[0]).toBe('task-1');
    expect(params[1]).toBe('11111111-1111-1111-1111-111111111111');
    expect(String(params[2])).toContain('不要再用旧接口了，改成 v2');

    expect(enqueueEvent).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        eventType: 'USER_DIRECTIVE',
        targetAgentId: 'agent-1',
        urgent: true,
        payload: expect.objectContaining({ taskId: 'task-1', channel: 'SIDEBAND' }),
      }),
    );
    expect(publishVisual).toHaveBeenCalledWith(
      'CORRECTION_CAPTURED',
      expect.objectContaining({ agentId: 'agent-1', channel: 'SIDEBAND' }),
    );
  });

  it('reports false instead of throwing when the write fails', async () => {
    const query = vi.fn().mockRejectedValue(new Error('db down'));
    const queued = await queueSidebandDirective({
      pool: makePool(query) as never,
      eventQueue: { enqueueEvent: vi.fn() } as never,
      agentId: 'agent-1',
      taskId: 'task-1',
      messageSeq: 1,
      text: '改成 v2',
      signal: { score: 0.7, matchedMarkers: ['改成'] },
      publishVisual: vi.fn(),
    });
    expect(queued).toBe(false);
  });
});