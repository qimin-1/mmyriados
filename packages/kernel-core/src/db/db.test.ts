import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { SYSTEM_CONFIG_DEFAULTS } from '@ai-town/shared-types';
import type { Pool } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  SystemConfigStore,
  createDbPool,
  ensureActiveHalfvecIndexes,
  isQuietHours,
  ownerDateString,
  runMigrations,
  withTransaction,
} from './index.js';

/*
 * The repository root, derived from this file rather than hardcoded: the tests
 * must run from a clone at any path, not only from the deployment directory.
 */
const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../..');
const ENV_FILE_PATH = path.join(REPO_ROOT, '.env');
if (fs.existsSync(ENV_FILE_PATH) && typeof process.loadEnvFile === 'function') {
  process.loadEnvFile(ENV_FILE_PATH);
}

const EXPECTED_35_TABLES = [
  'system_configs',
  'users',
  'auth_sessions',
  'edge_pairing_tokens',
  'vault_secret_metadata',
  'api_endpoints',
  'api_models',
  'quota_ledgers',
  'zones',
  'agents',
  'zone_leases',
  'event_queue',
  'campaigns',
  'campaign_blackboards',
  'war_room_sessions',
  'strategic_horizons',
  'tasks',
  'task_checkpoints',
  'memories',
  'agent_core_memory_blocks',
  'memory_entity_edges',
  'experience_playbooks',
  'perception_hot_states',
  'archive_events',
  'archive_dossier_nodes',
  'agent_activation_logs',
  'depot_artifacts',
  'approval_requests',
  'agent_schedules',
  'agent_chat_messages',
  'prompt_templates',
  'life_concierge_items',
  'skills_arsenal',
  'nexus_nodes',
  'nexus_edges',
] as const;

describe('kernel-core db layer', () => {
  let pool: Pool;

  beforeAll(async () => {
    const testDbUrl = process.env.TEST_DATABASE_URL;
    if (!testDbUrl) {
      throw new Error('TEST_DATABASE_URL must be configured in the repository .env');
    }
    pool = createDbPool(testDbUrl);
  });

  afterAll(async () => {
    await pool.end();
  });

  it('runs migrations idempotently and creates all 35 core tables', async () => {
    await runMigrations(pool);
    const secondRun = await runMigrations(pool);
    expect(secondRun).toEqual([]);

    const res = await pool.query<{ tablename: string }>(
      `SELECT tablename FROM pg_tables WHERE schemaname = 'public' ORDER BY tablename ASC`,
    );
    const actualTables = new Set(res.rows.map((r) => r.tablename));

    expect(actualTables.has('_schema_migrations')).toBe(true);
    for (const tableName of EXPECTED_35_TABLES) {
      expect(actualTables.has(tableName)).toBe(true);
    }

    // Migrations after 0001 add their own tables (plans, runs, intakes, decisions…), so
    // the original 35 is a floor. The per-table assertions above are the real check
    // that the base schema survived.
    const coreCount = res.rows.filter((r) => r.tablename !== '_schema_migrations').length;
    expect(coreCount).toBeGreaterThanOrEqual(35);
  });

  it('enforces append-only immutability on archive_events via trigger', async () => {
    const insertRes = await pool.query<{ event_id: string }>(
      `INSERT INTO archive_events (event_category, source_id, summary_text, payload_json)
       VALUES ('TEST_AUDIT', 'kernel-core-test', 'immutable test row', '{"ok":true}'::jsonb)
       RETURNING event_id`,
    );
    const eventId = insertRes.rows[0]!.event_id;

    await expect(
      pool.query(`UPDATE archive_events SET summary_text = 'tampered' WHERE event_id = $1`, [eventId]),
    ).rejects.toThrow(/append-only/i);

    await expect(
      pool.query(`DELETE FROM archive_events WHERE event_id = $1`, [eventId]),
    ).rejects.toThrow(/append-only/i);
  });

  it('creates and switches partial halfvec HNSW indexes for valid dimensions', async () => {
    await expect(ensureActiveHalfvecIndexes(pool, 128)).rejects.toThrow(RangeError);
    await expect(ensureActiveHalfvecIndexes(pool, 4001)).rejects.toThrow(RangeError);
    await expect(ensureActiveHalfvecIndexes(pool, 1024.5)).rejects.toThrow(RangeError);

    await ensureActiveHalfvecIndexes(pool, 1024);
    const idx1024 = await pool.query<{ indexname: string; indexdef: string }>(
      `SELECT indexname, indexdef FROM pg_indexes
       WHERE schemaname = 'public' AND indexname IN ('idx_memories_vec_active', 'idx_playbooks_vec_active')
       ORDER BY indexname ASC`,
    );
    expect(idx1024.rows).toHaveLength(2);
    for (const row of idx1024.rows) {
      expect(row.indexdef).toContain('halfvec(1024)');
      expect(row.indexdef).toContain('embedding_dim = 1024');
    }

    await ensureActiveHalfvecIndexes(pool, 3072);
    const idx3072 = await pool.query<{ indexname: string; indexdef: string }>(
      `SELECT indexname, indexdef FROM pg_indexes
       WHERE schemaname = 'public' AND indexname IN ('idx_memories_vec_active', 'idx_playbooks_vec_active')
       ORDER BY indexname ASC`,
    );
    expect(idx3072.rows).toHaveLength(2);
    for (const row of idx3072.rows) {
      expect(row.indexdef).toContain('halfvec(3072)');
      expect(row.indexdef).toContain('embedding_dim = 3072');
    }
  });

  it('rolls back transactions on error and commits on success', async () => {
    const keyOk = `test.tx.ok.${Date.now()}`;
    const keyFail = `test.tx.fail.${Date.now()}`;

    await withTransaction(pool, async (client) => {
      await client.query(
        `INSERT INTO system_configs (config_key, config_value_json, config_version, updated_by)
         VALUES ($1, '"committed"'::jsonb, 1, 'TEST')`,
        [keyOk],
      );
    });

    await expect(
      withTransaction(pool, async (client) => {
        await client.query(
          `INSERT INTO system_configs (config_key, config_value_json, config_version, updated_by)
           VALUES ($1, '"rolled_back"'::jsonb, 1, 'TEST')`,
          [keyFail],
        );
        throw new Error('forced rollback');
      }),
    ).rejects.toThrow('forced rollback');

    const okRes = await pool.query('SELECT 1 FROM system_configs WHERE config_key = $1', [keyOk]);
    const failRes = await pool.query('SELECT 1 FROM system_configs WHERE config_key = $1', [keyFail]);
    expect(okRes.rowCount).toBe(1);
    expect(failRes.rowCount).toBe(0);

    await pool.query('DELETE FROM system_configs WHERE config_key = $1', [keyOk]);
  });

  it('computes ownerDateString and isQuietHours accurately across timezones', () => {
    // 2026-06-15T20:00:00Z -> 2026-06-16 04:00 in Asia/Shanghai, 2026-06-15 16:00 in America/New_York
    const utcInstant = new Date('2026-06-15T20:00:00.000Z');
    expect(ownerDateString('Asia/Shanghai', utcInstant)).toBe('2026-06-16');
    expect(ownerDateString('America/New_York', utcInstant)).toBe('2026-06-15');

    // Overnight quiet hours 23:30-08:00
    expect(isQuietHours('23:30-08:00', 'Asia/Shanghai', utcInstant)).toBe(true); // 04:00 local
    expect(isQuietHours('23:30-08:00', 'America/New_York', utcInstant)).toBe(false); // 16:00 local
    expect(isQuietHours('23:30-08:00', 'Asia/Shanghai', new Date('2026-06-15T15:30:00.000Z'))).toBe(true); // 23:30 local
    expect(isQuietHours('23:30-08:00', 'Asia/Shanghai', new Date('2026-06-16T00:00:00.000Z'))).toBe(false); // 08:00 local

    // Same-day range
    expect(isQuietHours('13:00-17:00', 'America/New_York', utcInstant)).toBe(true); // 16:00 local
    expect(isQuietHours('off', 'Asia/Shanghai', utcInstant)).toBe(false);
    expect(() => isQuietHours('bad-format', 'Asia/Shanghai', utcInstant)).toThrow();
  });

  it('seeds defaults and performs atomic versioned snapshots in SystemConfigStore', async () => {
    const storeA = new SystemConfigStore(pool);
    const storeB = new SystemConfigStore(pool);

    const snap1 = await storeA.init('TEST_INIT');
    expect(Object.isFrozen(snap1)).toBe(true);
    expect(Object.isFrozen(snap1.values)).toBe(true);
    expect(snap1.values['global.owner_timezone']).toBe(SYSTEM_CONFIG_DEFAULTS['global.owner_timezone']);
    expect(snap1.values['wakeup.max_hop_depth']).toBe(8);

    for (const defaultKey of Object.keys(SYSTEM_CONFIG_DEFAULTS)) {
      expect(Object.prototype.hasOwnProperty.call(snap1.values, defaultKey)).toBe(true);
    }

    await storeB.getSnapshot();
    const prevVersion = snap1.version;
    const snap2 = await storeA.patchConfig('runtime.max_concurrent_awake_zones', 9, 'TEST_PATCH');

    expect(snap2.version).toBeGreaterThan(prevVersion);
    expect(snap2.values['runtime.max_concurrent_awake_zones']).toBe(9);
    // Earlier snapshot remains immutable
    expect(snap1.values['runtime.max_concurrent_awake_zones']).toBe(
      SYSTEM_CONFIG_DEFAULTS['runtime.max_concurrent_awake_zones'],
    );

    const syncedSnapB = await storeB.getSnapshot();
    expect(syncedSnapB.version).toBe(snap2.version);
    expect(syncedSnapB.values['runtime.max_concurrent_awake_zones']).toBe(9);

    // Restore default
    await storeA.patchConfig(
      'runtime.max_concurrent_awake_zones',
      SYSTEM_CONFIG_DEFAULTS['runtime.max_concurrent_awake_zones'],
      'TEST_RESTORE',
    );
  });
});
