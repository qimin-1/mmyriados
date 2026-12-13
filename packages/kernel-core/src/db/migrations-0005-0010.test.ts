/**
 * The schema changes this round depends on, asserted against a real database.
 *
 * Each migration here backs a behaviour that fails silently when the column or
 * index is missing: a claim generation that is never stored cannot be checked, a
 * receipt index that does not exist dedupes nothing, and a reservation counter
 * that is absent turns every concurrent check into a read of the same number.
 * Asserting the shapes keeps a migration from being "applied" without effect.
 */
import { describe, expect, it } from 'vitest';

import fs from 'node:fs';
import path from 'node:path';

/**
 * Reads `TEST_DATABASE_URL` from the repository `.env`.
 *
 * Vitest does not load `.env`, and only a suite that happens to run earlier in the
 * same worker populates it — so reading the file here makes the suite independent of
 * ordering instead of skipping when it is run alone.
 */
function testDatabaseUrl(): string | undefined {
  if (process.env['TEST_DATABASE_URL']) return process.env['TEST_DATABASE_URL'];
  try {
    const envPath = path.resolve(process.cwd(), '.env');
    for (const line of fs.readFileSync(envPath, 'utf8').split(/\r?\n/)) {
      const trimmed = line.trim();
      if (trimmed.length === 0 || trimmed.startsWith('#')) continue;
      const eq = trimmed.indexOf('=');
      if (eq <= 0) continue;
      const key = trimmed.slice(0, eq).trim();
      const value = trimmed.slice(eq + 1).trim();
      if (process.env[key] === undefined) process.env[key] = value;
    }
  } catch {
    return undefined;
  }
  return process.env['TEST_DATABASE_URL'];
}

const url = testDatabaseUrl();

interface ColumnRow {
  table_name: string;
  column_name: string;
  data_type: string;
  column_default: string | null;
}

describe.runIf(Boolean(url))('migrations 0005-0010, against a real database', () => {
  it('stores a claim owner and generation on every claimed event', async () => {
    const { default: pg } = await import('pg');
    const pool = new pg.Pool({ connectionString: url });
    try {
      const cols = await pool.query<ColumnRow>(
        `SELECT table_name, column_name, data_type, column_default
           FROM information_schema.columns
          WHERE table_name = 'event_queue'
            AND column_name IN ('claimed_at', 'claim_owner', 'claim_generation')
          ORDER BY column_name`,
      );
      expect(cols.rows.map((r) => r.column_name)).toEqual([
        'claim_generation',
        'claim_owner',
        'claimed_at',
      ]);
      const generation = cols.rows.find((r) => r.column_name === 'claim_generation');
      // Non-null with a default, so a row written before the migration still compares.
      expect(generation?.column_default).not.toBeNull();

      const idx = await pool.query(
        `SELECT 1 FROM pg_indexes WHERE indexname = 'idx_event_queue_claimed'`,
      );
      expect(idx.rowCount).toBe(1);
    } finally {
      await pool.end();
    }
  });

  it('makes an edge receipt a database fact, not an in-process set', async () => {
    const { default: pg } = await import('pg');
    const pool = new pg.Pool({ connectionString: url });
    try {
      const res = await pool.query<{ indexdef: string }>(
        `SELECT indexdef FROM pg_indexes WHERE indexname = 'uq_archive_events_edge_receipt'`,
      );
      expect(res.rowCount).toBe(1);
      const def = res.rows[0]!.indexdef;
      // Unique, keyed on the device plus the frame's own idempotency id, and partial
      // so the ordinary audit rows are not constrained by it.
      expect(def).toMatch(/UNIQUE/i);
      expect(def).toContain('idempotencyId');
      expect(def).toMatch(/WHERE/i);
    } finally {
      await pool.end();
    }
  });

  it('holds a reservation counter separate from what was consumed', async () => {
    const { default: pg } = await import('pg');
    const pool = new pg.Pool({ connectionString: url });
    try {
      const col = await pool.query<ColumnRow>(
        `SELECT table_name, column_name, data_type, column_default
           FROM information_schema.columns
          WHERE table_name = 'quota_ledgers' AND column_name = 'reserved_tokens'`,
      );
      expect(col.rowCount).toBe(1);
      // Zero default: an existing row reserves nothing until somebody asks.
      expect(col.rows[0]!.column_default).toContain('0');

      const idx = await pool.query(
        `SELECT 1 FROM pg_indexes WHERE indexname = 'idx_quota_ledgers_reserved'`,
      );
      expect(idx.rowCount).toBe(1);
    } finally {
      await pool.end();
    }
  });

  it('remembers which device boot and sequence a hot state came from', async () => {
    const { default: pg } = await import('pg');
    const pool = new pg.Pool({ connectionString: url });
    try {
      const cols = await pool.query<ColumnRow>(
        `SELECT table_name, column_name, data_type, column_default
           FROM information_schema.columns
          WHERE table_name = 'perception_hot_states'
            AND column_name IN ('boot_id', 'last_seq')
          ORDER BY column_name`,
      );
      expect(cols.rows.map((r) => r.column_name)).toEqual(['boot_id', 'last_seq']);
    } finally {
      await pool.end();
    }
  });

  it('gives an approval a deadline the console can compare against', async () => {
    const { default: pg } = await import('pg');
    const pool = new pg.Pool({ connectionString: url });
    try {
      const col = await pool.query<ColumnRow>(
        `SELECT table_name, column_name, data_type, column_default
           FROM information_schema.columns
          WHERE table_name = 'approval_requests' AND column_name = 'expires_at'`,
      );
      expect(col.rowCount).toBe(1);
      // Nullable: a NULL deadline is the pre-existing "no expiry" behaviour.
      const nullable = await pool.query<{ is_nullable: string }>(
        `SELECT is_nullable FROM information_schema.columns
          WHERE table_name = 'approval_requests' AND column_name = 'expires_at'`,
      );
      expect(nullable.rows[0]!.is_nullable).toBe('YES');

      const idx = await pool.query(
        `SELECT 1 FROM pg_indexes WHERE indexname = 'idx_approval_pending_expiry'`,
      );
      expect(idx.rowCount).toBe(1);
    } finally {
      await pool.end();
    }
  });

  it('records which model produced an embedding, so a switch can backfill', async () => {
    const { default: pg } = await import('pg');
    const pool = new pg.Pool({ connectionString: url });
    try {
      const cols = await pool.query<ColumnRow>(
        `SELECT table_name, column_name, data_type, column_default
           FROM information_schema.columns
          WHERE table_name IN ('memories', 'experience_playbooks')
            AND column_name = 'embedding_model'
          ORDER BY table_name`,
      );
      expect(cols.rows.map((r) => r.table_name)).toEqual(['experience_playbooks', 'memories']);
      // Nullable and without a default: a row embedded before this column exists is
      // "unknown model", which is exactly the row a backfill must pick up.
      for (const row of cols.rows) {
        expect(row.column_default).toBeNull();
      }
    } finally {
      await pool.end();
    }
  });
});
