import pg from 'pg';

const { Pool, types } = pg;

/**
 * BIGINT (oid 20) and NUMERIC (oid 1700) arrive as JavaScript numbers by
 * default, which silently loses precision on 18-decimal token amounts and on
 * large sequences. Both are kept as strings; the API contract wants `amount`
 * as a string anyway.
 */
types.setTypeParser(20, (value) => value);
types.setTypeParser(1700, (value) => value);

export type DbPool = pg.Pool;
export type DbClient = pg.PoolClient;

export function createPool(databaseUrl: string): DbPool {
  return new Pool({
    connectionString: databaseUrl,
    max: 10,
    idleTimeoutMillis: 30_000,
    connectionTimeoutMillis: 10_000,
  });
}

/** Runs `fn` inside a transaction, rolling back on any throw. */
export async function withTransaction<T>(
  pool: DbPool,
  fn: (client: DbClient) => Promise<T>,
): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const result = await fn(client);
    await client.query('COMMIT');
    return result;
  } catch (error) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}
