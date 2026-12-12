/**
 * The reminder bookkeeping statement has to run against a real PostgreSQL.
 *
 * The unit suite above mocks the pool, so it can only see the statement's shape — and the
 * shape was wrong: `(notes_json->'remindedOffsets')::int[]` casts jsonb to integer[], which
 * PostgreSQL refuses. Measured on the live town, the console received
 * `TOAST_ERROR: cannot cast type jsonb to integer[]` once per tick for as long as an item
 * was inside its reminder window, and no reminder after the first was ever written.
 *
 * This suite runs `sweepErrands` against a real database with an item that already carries
 * `remindedOffsets`, which is the case that failed. Skipped when `TEST_DATABASE_URL` is not
 * set, like the other integration suites.
 */
import { describe, expect, it } from 'vitest';

import { sweepErrands } from './errand-reminders.js';

const url = process.env['TEST_DATABASE_URL'];

describe.runIf(Boolean(url))('the errand reminder bookkeeping, against a real database', () => {
  it('appends a new offset to a jsonb history that already has one', async () => {
    const { default: pg } = await import('pg');
    const pool = new pg.Pool({ connectionString: url });
    // Three days before the due date, so the 3-day offset is due and 7 has already gone.
    const dueAt = new Date(Date.now() + 3 * 86_400_000);
    const fingerprint = `errand-jsonb-${String(Date.now())}`;

    try {
      await pool.query(
        `INSERT INTO life_concierge_items
           (category, dedup_fingerprint, title, calendar_type, recurrence_rule,
            next_due_at, advance_remind_days, status, notes_json)
         VALUES ('BILL', $1, 'jsonb 历史回归', 'SOLAR', 'ONCE', $2, $3::int[], 'UPCOMING', $4::jsonb)`,
        [fingerprint, dueAt, [7, 3, 0], JSON.stringify({ remindedOffsets: [7] })],
      );

      const sent: string[] = [];
      const result = await sweepErrands({
        pool: pool as never,
        wsHub: {
          publishAlert: (kind: string) => sent.push(kind),
          publishVisual: () => undefined,
        },
        ownerTimezone: 'Asia/Shanghai',
      } as never);

      // The sweep must not throw, and the 3-day reminder must be recorded.
      expect(result.reminded).toBeGreaterThanOrEqual(1);
      const after = await pool.query<{ data: unknown }>(
        `SELECT notes_json->'remindedOffsets' AS data
           FROM life_concierge_items WHERE dedup_fingerprint = $1`,
        [fingerprint],
      );
      const history = (after.rows[0]?.data ?? []) as number[];
      expect(Array.isArray(history)).toBe(true);
      expect(history).toContain(3);
      expect(history).toContain(7);
    } finally {
      await pool.query(`DELETE FROM life_concierge_items WHERE dedup_fingerprint = $1`, [
        fingerprint,
      ]);
      await pool.end();
    }
  });
});
