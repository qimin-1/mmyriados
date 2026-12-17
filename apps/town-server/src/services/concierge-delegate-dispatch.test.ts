import { describe, expect, it, vi } from 'vitest';
import { executeConciergeAction } from './concierge-v72-service.js';

describe('concierge delegate dispatch', () => {
  it('enqueues TASK_DISPATCH for the delegated task instead of leaving it QUEUED', async () => {
    const item = {
      item_id: '11111111-1111-4111-8111-111111111111',
      title: '交水电费',
      status: 'OPEN',
      calendar_type: 'GREGGORIAN',
      next_due_at: new Date().toISOString(),
      version: 1,
    };
    const queries: string[] = [];
    const pool = {
      query: async (sql: string) => {
        queries.push(sql);
        if (sql.includes('SELECT * FROM life_concierge_items')) return { rows: [item] };
        if (sql.includes('UPDATE life_concierge_items')) return { rows: [{ ...item, status: 'DELEGATED' }] };
        if (sql.includes('INSERT INTO life_occurrences')) return { rows: [{}] };
        return { rows: [] };
      },
    } as never;
    const enqueueDispatch = vi.fn(async () => ({ eventId: 1 }));

    const result = await executeConciergeAction(pool, item.item_id, 'delegate', {}, { enqueueDispatch });

    expect(result.statusCode).toBe(200);
    expect(typeof result.payload['taskId']).toBe('string');
    expect(enqueueDispatch).toHaveBeenCalledWith(
      expect.objectContaining({ agentId: 'mayor', itemId: item.item_id }),
    );
    expect(queries.some((sql) => sql.includes('INSERT INTO tasks'))).toBe(true);
  });
});
