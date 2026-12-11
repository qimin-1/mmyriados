/**
 * The tap statement has to keep the order the owner clicked in.
 *
 * The unit test mocks the pool, so it can only assert the statement's SHAPE. This one runs
 * the production function against a real Postgres, which is where the first version's bug
 * showed up: taps made 10 → 20 → 30 came back `30,10,20`, because the old statement
 * appended and then asked `jsonb_agg(… ORDER BY ord DESC)` to re-sort — an ordering jsonb
 * does not preserve.
 *
 * Skipped when `TEST_DATABASE_URL` is not set, like the other integration suites.
 */
import { describe, expect, it } from 'vitest';

import { registerScreenTap } from './screen-tap.js';

const url = process.env['TEST_DATABASE_URL'];

describe.runIf(Boolean(url))('the tap queue, against a real database', () => {
  it('keeps click order after several taps', async () => {
    const { default: pg } = await import('pg');
    const pool = new pg.Pool({ connectionString: url });
    const taskId = '00000000-0000-4000-8000-0000000ab101';

    try {
      // The test database has no seeded agents, so this suite owns its own.
      await pool.query("DELETE FROM agents WHERE agent_id = 'tap-order-agent'");
      await pool.query(
        `INSERT INTO agents (agent_id, display_name, role, home_zone_id, current_zone_id, lifecycle_state, persona_card)
         VALUES ('tap-order-agent', 'tap order', 'WORKER_NPC', 'zone.citadel', 'zone.citadel', 'IDLE', 'test')
         ON CONFLICT (agent_id) DO NOTHING`,
      );
      await pool.query('DELETE FROM tasks WHERE task_id = $1', [taskId]);
      await pool.query(
        `INSERT INTO tasks (task_id, target_zone_id, assigned_agent_id, title, objective_spec,
                            priority, status, rework_count, l1_retry_count, virtual_token_limit, tokens_consumed)
         VALUES ($1, 'zone.citadel', 'tap-order-agent', 'order test', '{}'::jsonb, 50,
                 'SUSPENDED_HUMAN_ASSIST', 0, 0, 1000, 0)`,
        [taskId],
      );

      for (const [x, y] of [
        [10, 20],
        [30, 40],
        [50, 60],
      ] as const) {
        const result = await registerScreenTap(pool as never, async () => undefined, {
          zoneId: 'zone.citadel',
          xPercent: x,
          yPercent: y,
        });
        expect(result.ok).toBe(true);
      }

      const back = await pool.query(
        `SELECT objective_spec->'screenTaps' AS taps FROM tasks WHERE task_id = $1`,
        [taskId],
      );
      const xs = (back.rows[0]?.taps ?? []).map((tap: { x: number }) => tap.x);
      // Newest first, and the newest is the 50 that was just recorded.
      expect(xs).toEqual([50, 30, 10]);
    } finally {
      await pool.query('DELETE FROM tasks WHERE task_id = $1', [taskId]);
      await pool.query("DELETE FROM agents WHERE agent_id IN ('tap-order-agent','tap-cap-agent')");
      await pool.end();
    }
  });

  it('caps the retained taps without reordering them', async () => {
    const { default: pg } = await import('pg');
    const pool = new pg.Pool({ connectionString: url });
    const taskId = '00000000-0000-4000-8000-0000000ab102';

    try {
      await pool.query("DELETE FROM agents WHERE agent_id = 'tap-cap-agent'");
      await pool.query(
        `INSERT INTO agents (agent_id, display_name, role, home_zone_id, current_zone_id, lifecycle_state, persona_card)
         VALUES ('tap-cap-agent', 'tap cap', 'WORKER_NPC', 'zone.citadel', 'zone.citadel', 'IDLE', 'test')
         ON CONFLICT (agent_id) DO NOTHING`,
      );
      await pool.query('DELETE FROM tasks WHERE task_id = $1', [taskId]);
      await pool.query(
        `INSERT INTO tasks (task_id, target_zone_id, assigned_agent_id, title, objective_spec,
                            priority, status, rework_count, l1_retry_count, virtual_token_limit, tokens_consumed)
         VALUES ($1, 'zone.citadel', 'tap-cap-agent', 'cap test', '{}'::jsonb, 50,
                 'SUSPENDED_HUMAN_ASSIST', 0, 0, 1000, 0)`,
        [taskId],
      );

      for (let i = 1; i <= 25; i += 1) {
        await registerScreenTap(pool as never, async () => undefined, {
          zoneId: 'zone.citadel',
          xPercent: i,
          yPercent: i,
        });
      }

      const back = await pool.query(
        `SELECT jsonb_array_length(objective_spec->'screenTaps') AS n,
                objective_spec->'screenTaps' AS taps
           FROM tasks WHERE task_id = $1`,
        [taskId],
      );
      expect(back.rows[0].n).toBe(20);
      // The newest twenty, still newest-first: 25 down to 6.
      const xs = (back.rows[0].taps ?? []).map((tap: { x: number }) => tap.x);
      expect(xs[0]).toBe(25);
      expect(xs[19]).toBe(6);
      expect(xs).toEqual([...xs].sort((a: number, b: number) => b - a));
    } finally {
      await pool.query('DELETE FROM tasks WHERE task_id = $1', [taskId]);
      await pool.query("DELETE FROM agents WHERE agent_id IN ('tap-order-agent','tap-cap-agent')");
      await pool.end();
    }
  });
});
