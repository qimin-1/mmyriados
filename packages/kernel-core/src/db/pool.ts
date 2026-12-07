import { Pool, type PoolClient, type PoolConfig } from 'pg';

/**
 * Create a PostgreSQL connection pool using the supplied connection string
 * or `process.env.DATABASE_URL`.
 */
export function createDbPool(connectionString?: string, overrides?: Omit<PoolConfig, 'connectionString'>): Pool {
  const resolvedUrl = connectionString ?? process.env.DATABASE_URL;
  if (!resolvedUrl || resolvedUrl.trim().length === 0) {
    throw new Error('PostgreSQL connection string is required (pass connectionString or set DATABASE_URL)');
  }

  return new Pool({
    max: 20,
    idleTimeoutMillis: 30_000,
    connectionTimeoutMillis: 10_000,
    ...overrides,
    connectionString: resolvedUrl,
  });
}

/**
 * Execute `fn` inside a single PostgreSQL transaction, rolling back on any thrown error.
 */
export async function withTransaction<T>(
  pool: Pool,
  fn: (client: PoolClient) => Promise<T>,
): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const result = await fn(client);
    await client.query('COMMIT');
    return result;
  } catch (error) {
    try {
      await client.query('ROLLBACK');
    } catch {
      // Preserve the original failure when rollback itself errors on a broken connection.
    }
    throw error;
  } finally {
    client.release();
  }
}
