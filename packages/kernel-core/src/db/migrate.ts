import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Pool } from 'pg';
import { withTransaction } from './pool.js';

const DEFAULT_MIGRATIONS_DIR = fileURLToPath(new URL('../../migrations', import.meta.url));
const MIGRATION_LOCK_KEY = 88010001;
const MIN_EMBEDDING_DIM = 256;
const MAX_EMBEDDING_DIM = 4000;

/**
 * Apply pending `.sql` migrations idempotently using the `_schema_migrations` tracking table.
 * Returns the filenames newly applied during this invocation.
 */
export async function runMigrations(pool: Pool, migrationsDir = DEFAULT_MIGRATIONS_DIR): Promise<string[]> {
  const entries = await fs.readdir(migrationsDir, { withFileTypes: true });
  const sqlFiles = entries
    .filter((entry) => entry.isFile() && entry.name.endsWith('.sql'))
    .map((entry) => entry.name)
    .sort((a, b) => a.localeCompare(b));

  if (sqlFiles.length === 0) {
    return [];
  }

  return withTransaction(pool, async (client) => {
    await client.query('SELECT pg_advisory_xact_lock($1)', [MIGRATION_LOCK_KEY]);
    await client.query(`
      CREATE TABLE IF NOT EXISTS _schema_migrations (
        filename TEXT PRIMARY KEY,
        applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
    `);

    const appliedResult = await client.query<{ filename: string }>(
      'SELECT filename FROM _schema_migrations',
    );
    const appliedSet = new Set(appliedResult.rows.map((row) => row.filename));
    const newlyApplied: string[] = [];

    for (const filename of sqlFiles) {
      if (appliedSet.has(filename)) {
        continue;
      }
      const fullPath = path.join(migrationsDir, filename);
      const sql = await fs.readFile(fullPath, 'utf8');
      await client.query(sql);
      await client.query(
        'INSERT INTO _schema_migrations (filename) VALUES ($1) ON CONFLICT (filename) DO NOTHING',
        [filename],
      );
      newlyApplied.push(filename);
    }

    return newlyApplied;
  });
}

interface IndexTarget {
  readonly indexName: string;
  readonly tableName: string;
}

const HALFVEC_INDEX_TARGETS: readonly IndexTarget[] = [
  { indexName: 'idx_memories_vec_active', tableName: 'memories' },
  { indexName: 'idx_playbooks_vec_active', tableName: 'experience_playbooks' },
];

/**
 * Ensure partial halfvec HNSW expression indexes exist for the active embedding dimension (256..4000).
 * Recreates an index automatically if an existing one was built for a different dimension.
 */
export async function ensureActiveHalfvecIndexes(pool: Pool, dim: number): Promise<void> {
  if (!Number.isInteger(dim) || dim < MIN_EMBEDDING_DIM || dim > MAX_EMBEDDING_DIM) {
    throw new RangeError(
      `Embedding dimension must be an integer between ${MIN_EMBEDDING_DIM} and ${MAX_EMBEDDING_DIM}, got ${String(dim)}`,
    );
  }

  const expectedCast = `halfvec(${dim})`;
  const expectedPredicate = `embedding_dim = ${dim}`;

  for (const target of HALFVEC_INDEX_TARGETS) {
    const existing = await pool.query<{ indexdef: string }>(
      `SELECT indexdef FROM pg_indexes WHERE schemaname = 'public' AND tablename = $1 AND indexname = $2`,
      [target.tableName, target.indexName],
    );

    const currentDef = existing.rows[0]?.indexdef ?? '';
    const matchesCurrentDim =
      currentDef.includes(expectedCast) && currentDef.includes(expectedPredicate);

    if (existing.rows.length > 0 && !matchesCurrentDim) {
      await pool.query(`DROP INDEX CONCURRENTLY IF EXISTS ${target.indexName}`);
    }

    if (existing.rows.length === 0 || !matchesCurrentDim) {
      await pool.query(
        `CREATE INDEX CONCURRENTLY IF NOT EXISTS ${target.indexName}
         ON ${target.tableName} USING hnsw ((embedding::halfvec(${dim})) halfvec_cosine_ops)
         WHERE embedding_dim = ${dim}`,
      );
    }
  }
}
