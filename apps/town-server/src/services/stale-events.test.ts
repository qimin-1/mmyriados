/**
 * A dead consumer's leftovers must not block the queue.
 *
 * The claim sets PROCESSING and the drain marks a batch DONE. A process that dies
 * mid-batch leaves those rows PROCESSING forever — the claim only ever looks at
 * PENDING, and the boot-time recovery runs once. Measured on the live town: 27 stuck
 * rows, and a task submitted minutes earlier still QUEUED with zero tokens spent.
 */
import { describe, expect, it, vi } from 'vitest';

import { releaseStaleProcessingEvents, STALE_PROCESSING_SECONDS } from './stale-events.js';

function pool(rows: Array<{ status: string }>) {
  const calls: Array<{ sql: string; values?: unknown[] }> = [];
  return {
    calls,
    pool: {
      query: vi.fn(async (sql: string, values?: unknown[]) => {
        calls.push({ sql, values });
        return { rows, rowCount: rows.length };
      }),
    } as never,
  };
}

describe('stale event sweep', () => {
  it('requeues an event under the attempt ceiling', async () => {
    const { pool: p, calls } = pool([{ status: 'PENDING' }]);
    const result = await releaseStaleProcessingEvents(p);

    expect(result).toEqual({ requeued: 1, deadLettered: 0 });
    expect(calls[0]!.sql).toContain("status = 'PROCESSING'");
    // The grace window is what keeps a live handler's event from being yanked.
    expect(calls[0]!.values?.[0]).toBe(STALE_PROCESSING_SECONDS);
  });

  it('dead-letters an event that has hit the ceiling, so a poison row cannot cycle', async () => {
    const { pool: p } = pool([{ status: 'DEAD_LETTER' }]);
    const result = await releaseStaleProcessingEvents(p);
    expect(result).toEqual({ requeued: 0, deadLettered: 1 });
  });

  it('counts both outcomes in one pass', async () => {
    const { pool: p } = pool([{ status: 'PENDING' }, { status: 'PENDING' }, { status: 'DEAD_LETTER' }]);
    const result = await releaseStaleProcessingEvents(p);
    expect(result).toEqual({ requeued: 2, deadLettered: 1 });
  });

  it('moves the row in the same statement that reads its attempts', async () => {
    const { pool: p, calls } = pool([]);
    await releaseStaleProcessingEvents(p);
    // One statement means two sweeps racing cannot double-count an event.
    expect(calls).toHaveLength(1);
    expect(calls[0]!.sql).toContain('RETURNING status');
    expect(calls[0]!.sql).toContain("payload_json->>'attempts'");
  });
});
