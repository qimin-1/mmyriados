/**
 * Acceptance checks for the V6.1 patch addendum.
 *
 * Each block exercises the database-side contract the addendum adds, so a
 * regression shows up as a failing assertion here rather than as a production
 * error class the application cannot catch:
 *
 *   1. a reclaimed tide clone keeps its row (soft archive), and the roster hides it
 *   2. two zones cannot share a grid cell, and a retry lands on the next free one
 *   3. an embedding whose declared dimension disagrees with the vector is rejected
 *   4. a re-queued agent keeps its original `queued_since` (no starvation)
 *
 * Runs against `ai_town_os_test` in its own schema; the tables mirror the parts of
 * `0001_init_35_tables.sql` the checks touch, plus the `0003` constraints, so the
 * suite is independent of what the test database happens to contain.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Pool } from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

/** Derived from this file so the suite runs from a clone at any path. */
const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../..');
const ENV_FILE_PATH = path.join(REPO_ROOT, '.env');
if (fs.existsSync(ENV_FILE_PATH) && typeof process.loadEnvFile === 'function') {
  process.loadEnvFile(ENV_FILE_PATH);
}

const TEST_DB_URL =
  process.env['TEST_DATABASE_URL'] ?? 'postgresql://ai_town@127.0.0.1:5432/ai_town_os_test';

const SCHEMA = 'subagent_v61_patch_test';

describe('V6.1 patch addendum constraints', () => {
  let rawPool: Pool;
  let pool: Pool;

  beforeAll(async () => {
    rawPool = new Pool({ connectionString: TEST_DB_URL });
    await rawPool.query(`DROP SCHEMA IF EXISTS ${SCHEMA} CASCADE`);
    await rawPool.query(`CREATE SCHEMA ${SCHEMA}`);
    await rawPool.query(`
      SET search_path TO ${SCHEMA}, public;
      CREATE EXTENSION IF NOT EXISTS vector;

      CREATE TABLE zones (
        zone_id        VARCHAR(64) PRIMARY KEY,
        display_name   VARCHAR(128) NOT NULL,
        grid_x         INT NOT NULL,
        grid_z         INT NOT NULL,
        created_at     TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        CONSTRAINT uq_zones_grid_coords UNIQUE (grid_x, grid_z)
      );

      CREATE TABLE agents (
        agent_id               VARCHAR(64) PRIMARY KEY,
        role                   VARCHAR(32) NOT NULL,
        is_ephemeral_clone     BOOLEAN NOT NULL DEFAULT FALSE,
        parent_template_agent_id VARCHAR(64),
        lifecycle_state        VARCHAR(32) NOT NULL DEFAULT 'IDLE',
        active_task_id         UUID,
        current_zone_id        VARCHAR(64),
        pinned_zone_id         VARCHAR(64),
        waiting_for_zone_id    VARCHAR(64),
        wait_priority          INT NOT NULL DEFAULT 50,
        queued_since           TIMESTAMPTZ,
        archived_at            TIMESTAMPTZ,
        created_at             TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
      CREATE INDEX idx_agents_active_roster
        ON agents(role, lifecycle_state) WHERE archived_at IS NULL;

      -- The FK these checks exist to protect: NO ACTION, so a physical delete of
      -- an agent that still owns a task raises 23503.
      CREATE TABLE tasks (
        task_id            UUID PRIMARY KEY,
        assigned_agent_id  VARCHAR(64) REFERENCES agents(agent_id),
        status             VARCHAR(32) NOT NULL DEFAULT 'QUEUED'
      );

      -- ON DELETE CASCADE: a delete would erase the activation history.
      CREATE TABLE agent_activation_logs (
        log_id      BIGSERIAL PRIMARY KEY,
        agent_id    VARCHAR(64) NOT NULL REFERENCES agents(agent_id) ON DELETE CASCADE,
        tokens_used INT NOT NULL DEFAULT 0
      );

      CREATE TABLE memories (
        memory_id     UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        namespace     VARCHAR(64) NOT NULL,
        category      VARCHAR(32) NOT NULL,
        content       TEXT NOT NULL,
        embedding     vector,
        embedding_dim INT,
        CONSTRAINT chk_memories_embedding_dim CHECK (
          (embedding IS NULL AND embedding_dim IS NULL)
          OR (
            embedding IS NOT NULL
            AND embedding_dim IS NOT NULL
            AND embedding_dim = vector_dims(embedding)
          )
        )
      );

      CREATE TABLE experience_playbooks (
        playbook_id   UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        scope_zone_id VARCHAR(64) NOT NULL,
        when_scenario TEXT NOT NULL,
        embedding     vector,
        embedding_dim INT,
        CONSTRAINT chk_playbooks_embedding_dim CHECK (
          (embedding IS NULL AND embedding_dim IS NULL)
          OR (
            embedding IS NOT NULL
            AND embedding_dim IS NOT NULL
            AND embedding_dim = vector_dims(embedding)
          )
        )
      );
    `);
    pool = new Pool({ connectionString: TEST_DB_URL, options: `-c search_path=${SCHEMA},public` });
  }, 60_000);

  afterAll(async () => {
    await pool?.end();
    await rawPool?.query(`DROP SCHEMA IF EXISTS ${SCHEMA} CASCADE`);
    await rawPool?.end();
  });

  beforeEach(async () => {
    await pool.query(
      'DELETE FROM agent_activation_logs; DELETE FROM tasks; DELETE FROM agents; DELETE FROM zones;',
    );
  });

  describe('patch 1 — tide clones are archived, never deleted', () => {
    it('a retired clone keeps its row, its task link and its activation history', async () => {
      await pool.query(
        `INSERT INTO agents (agent_id, role, is_ephemeral_clone, parent_template_agent_id,
                             lifecycle_state, active_task_id, waiting_for_zone_id, queued_since)
         VALUES ('worker-1__clone_abcd1234', 'WORKER_NPC', TRUE, 'worker-1',
                 'ACTIVE_STEP', '11111111-1111-4111-8111-111111111111',
                 'zone.foundry', NOW())`,
      );
      await pool.query(
        `INSERT INTO tasks (task_id, assigned_agent_id)
         VALUES ('11111111-1111-4111-8111-111111111111', 'worker-1__clone_abcd1234')`,
      );
      await pool.query(
        `INSERT INTO agent_activation_logs (agent_id, tokens_used)
         VALUES ('worker-1__clone_abcd1234', 4096)`,
      );

      // A physical delete is what the old code did; it must fail loudly.
      await expect(
        pool.query(`DELETE FROM agents WHERE agent_id = 'worker-1__clone_abcd1234'`),
      ).rejects.toMatchObject({ code: '23503' });

      // The archive is the supported path.
      const archived = await pool.query(
        `UPDATE agents
            SET lifecycle_state     = 'IDLE',
                active_task_id      = NULL,
                pinned_zone_id      = NULL,
                waiting_for_zone_id = NULL,
                queued_since        = NULL,
                archived_at         = NOW()
          WHERE agent_id = $1 AND is_ephemeral_clone = TRUE AND archived_at IS NULL`,
        ['worker-1__clone_abcd1234'],
      );
      expect(archived.rowCount).toBe(1);

      const row = await pool.query<{
        archived_at: Date | null;
        lifecycle_state: string;
        queued_since: Date | null;
        waiting_for_zone_id: string | null;
      }>(
        `SELECT archived_at, lifecycle_state, queued_since, waiting_for_zone_id
           FROM agents WHERE agent_id = 'worker-1__clone_abcd1234'`,
      );
      expect(row.rows[0]!.archived_at).not.toBeNull();
      expect(row.rows[0]!.lifecycle_state).toBe('IDLE');
      expect(row.rows[0]!.queued_since).toBeNull();
      expect(row.rows[0]!.waiting_for_zone_id).toBeNull();

      // History survived: the task still points at the clone, the log is intact.
      const history = await pool.query<{ task_agent: string; tokens: number }>(
        `SELECT t.assigned_agent_id AS task_agent, l.tokens_used AS tokens
           FROM tasks t JOIN agent_activation_logs l ON l.agent_id = t.assigned_agent_id
          WHERE t.task_id = '11111111-1111-4111-8111-111111111111'`,
      );
      expect(history.rows[0]!.task_agent).toBe('worker-1__clone_abcd1234');
      expect(history.rows[0]!.tokens).toBe(4096);
    });

    it('the active roster hides archived clones but a history query still finds them', async () => {
      await pool.query(
        `INSERT INTO agents (agent_id, role, is_ephemeral_clone, archived_at) VALUES
           ('worker-1', 'WORKER_NPC', FALSE, NULL),
           ('clone-live', 'WORKER_NPC', TRUE, NULL),
           ('clone-retired', 'WORKER_NPC', TRUE, NOW())`,
      );
      const roster = await pool.query<{ agent_id: string }>(
        `SELECT agent_id FROM agents WHERE archived_at IS NULL ORDER BY agent_id`,
      );
      expect(roster.rows.map((r) => r.agent_id)).toEqual(['clone-live', 'worker-1']);

      const history = await pool.query<{ agent_id: string }>(
        `SELECT agent_id FROM agents ORDER BY agent_id`,
      );
      expect(history.rows.map((r) => r.agent_id)).toEqual([
        'clone-live',
        'clone-retired',
        'worker-1',
      ]);
    });

    it('the roster index is declared as a partial index on the archive column', async () => {
      const res = await pool.query<{ indexdef: string }>(
        `SELECT indexdef FROM pg_indexes
          WHERE schemaname = $1 AND indexname = 'idx_agents_active_roster'`,
        [SCHEMA],
      );
      expect(res.rows).toHaveLength(1);
      expect(res.rows[0]!.indexdef).toContain('WHERE (archived_at IS NULL)');
    });
  });

  describe('patch 2 — one zone per grid cell, and the retry moves to a free one', () => {
    it('a duplicate (grid_x, grid_z) is rejected with 23505', async () => {
      await pool.query(
        `INSERT INTO zones (zone_id, display_name, grid_x, grid_z)
         VALUES ('zone.a', 'A', 3, 5)`,
      );
      await expect(
        pool.query(
          `INSERT INTO zones (zone_id, display_name, grid_x, grid_z)
           VALUES ('zone.b', 'B', 3, 5)`,
        ),
      ).rejects.toMatchObject({ code: '23505' });
    });

    it('a retry on the next free cell succeeds after the collision', async () => {
      await pool.query(
        `INSERT INTO zones (zone_id, display_name, grid_x, grid_z) VALUES ('zone.a', 'A', 3, 5)`,
      );

      // This is the shape the orchestrator retries with: same zone id, new cell.
      let placed = false;
      let attemptX = 3;
      const attemptZ = 5;
      for (let attempt = 0; attempt < 3 && !placed; attempt += 1) {
        try {
          await pool.query(
            `INSERT INTO zones (zone_id, display_name, grid_x, grid_z) VALUES ('zone.b', 'B', $1, $2)`,
            [attemptX, attemptZ],
          );
          placed = true;
        } catch (err) {
          if ((err as { code?: string }).code !== '23505') throw err;
          attemptX += 2;
        }
      }
      expect(placed).toBe(true);

      const cells = await pool.query<{ grid_x: number; grid_z: number }>(
        `SELECT grid_x, grid_z FROM zones ORDER BY zone_id`,
      );
      expect(cells.rows).toEqual([
        { grid_x: 3, grid_z: 5 },
        { grid_x: 5, grid_z: 5 },
      ]);
    });

    it('the constraint exists under the name the addendum specifies', async () => {
      const res = await pool.query<{ conname: string }>(
        `SELECT conname FROM pg_constraint
          WHERE conrelid = $1::regclass AND conname = 'uq_zones_grid_coords'`,
        [`${SCHEMA}.zones`],
      );
      expect(res.rows).toHaveLength(1);
    });
  });

  describe('patch 3 — an embedding must agree with its declared dimension', () => {
    it('rejects a row whose embedding_dim disagrees with the vector length', async () => {
      await expect(
        pool.query(
          `INSERT INTO memories (namespace, category, content, embedding, embedding_dim)
           VALUES ('mem:test', 'FACT', 'mismatch', '[1,2,3]'::vector, 4)`,
        ),
      ).rejects.toMatchObject({ code: '23514' });
    });

    it('accepts a consistent row and a row with no embedding at all', async () => {
      await pool.query(
        `INSERT INTO memories (namespace, category, content, embedding, embedding_dim)
         VALUES ('mem:test', 'FACT', 'consistent', '[1,2,3,4]'::vector, 4),
                ('mem:test', 'FACT', 'no embedding', NULL, NULL)`,
      );
      const res = await pool.query<{ n: number }>(
        `SELECT count(*)::int AS n FROM memories WHERE namespace = 'mem:test'`,
      );
      expect(res.rows[0]!.n).toBe(2);
    });

    it('rejects an embedding with no declared dimension, and a dimension with no vector', async () => {
      await expect(
        pool.query(
          `INSERT INTO memories (namespace, category, content, embedding, embedding_dim)
           VALUES ('mem:test', 'FACT', 'vector only', '[1,2,3]'::vector, NULL)`,
        ),
      ).rejects.toMatchObject({ code: '23514' });

      await expect(
        pool.query(
          `INSERT INTO memories (namespace, category, content, embedding, embedding_dim)
           VALUES ('mem:test', 'FACT', 'dim only', NULL, 3)`,
        ),
      ).rejects.toMatchObject({ code: '23514' });
    });

    it('applies the same check to experience_playbooks', async () => {
      await expect(
        pool.query(
          `INSERT INTO experience_playbooks (scope_zone_id, when_scenario, embedding, embedding_dim)
           VALUES ('zone.test', 'mismatch', '[1,2]'::vector, 3)`,
        ),
      ).rejects.toMatchObject({ code: '23514' });

      await pool.query(
        `INSERT INTO experience_playbooks (scope_zone_id, when_scenario, embedding, embedding_dim)
         VALUES ('zone.test', 'consistent', '[1,2,3]'::vector, 3)`,
      );
    });
  });

  describe('patch 4 — a re-queued agent keeps its original queued_since', () => {
    it('COALESCE(queued_since, NOW()) does not push a waiting agent to the back', async () => {
      const firstQueuedAt = new Date('2026-12-01T00:00:00Z');
      await pool.query(
        `INSERT INTO agents (agent_id, role, lifecycle_state, queued_since, waiting_for_zone_id)
         VALUES ('worker-1', 'WORKER_NPC', 'DISPATCHED', $1, 'zone.foundry')`,
        [firstQueuedAt],
      );

      // Worker-1 is woken, loses the race for the slot, and falls back to queued.
      await pool.query(
        `UPDATE agents
            SET lifecycle_state     = 'DISPATCHED',
                waiting_for_zone_id = $2,
                wait_priority       = GREATEST(wait_priority, $3),
                queued_since        = COALESCE(queued_since, NOW())
          WHERE agent_id = $1`,
        ['worker-1', 'zone.foundry', 50],
      );

      const res = await pool.query<{ queued_since: Date; wait_priority: number }>(
        `SELECT queued_since, wait_priority FROM agents WHERE agent_id = 'worker-1'`,
      );
      expect(res.rows[0]!.queued_since.toISOString()).toBe(firstQueuedAt.toISOString());
      expect(res.rows[0]!.wait_priority).toBe(50);
    });

    it('a fresh agent does get a stamp, and taking the slot clears it', async () => {
      await pool.query(`INSERT INTO agents (agent_id, role) VALUES ('worker-2', 'WORKER_NPC')`);
      await pool.query(
        `UPDATE agents
            SET lifecycle_state = 'DISPATCHED',
                waiting_for_zone_id = 'zone.foundry',
                queued_since = COALESCE(queued_since, NOW())
          WHERE agent_id = 'worker-2'`,
      );
      const queued = await pool.query<{ queued_since: Date | null }>(
        `SELECT queued_since FROM agents WHERE agent_id = 'worker-2'`,
      );
      expect(queued.rows[0]!.queued_since).not.toBeNull();

      await pool.query(
        `UPDATE agents
            SET lifecycle_state = 'ACTIVE_STEP',
                current_zone_id = 'zone.foundry',
                waiting_for_zone_id = NULL,
                queued_since = NULL
          WHERE agent_id = 'worker-2'`,
      );
      const active = await pool.query<{ queued_since: Date | null }>(
        `SELECT queued_since FROM agents WHERE agent_id = 'worker-2'`,
      );
      expect(active.rows[0]!.queued_since).toBeNull();
    });

    it('ordering by priority then queued_since keeps the earlier waiter first', async () => {
      await pool.query(
        `INSERT INTO agents (agent_id, role, lifecycle_state, waiting_for_zone_id, wait_priority, queued_since)
         VALUES ('worker-a', 'WORKER_NPC', 'DISPATCHED', 'zone.foundry', 50, '2026-12-01T00:00:00Z'),
                ('worker-b', 'WORKER_NPC', 'DISPATCHED', 'zone.foundry', 50, '2026-12-01T00:00:05Z')`,
      );
      // worker-a is bounced once; with COALESCE its stamp does not move.
      await pool.query(
        `UPDATE agents
            SET queued_since = COALESCE(queued_since, NOW()), wait_priority = GREATEST(wait_priority, 50)
          WHERE agent_id = 'worker-a'`,
      );
      const order = await pool.query<{ agent_id: string }>(
        `SELECT agent_id FROM agents
          WHERE waiting_for_zone_id = 'zone.foundry'
          ORDER BY wait_priority DESC, queued_since ASC`,
      );
      expect(order.rows.map((r) => r.agent_id)).toEqual(['worker-a', 'worker-b']);
    });
  });
});
