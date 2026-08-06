import { readFile, readdir } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadConfig } from '../config/env.js';
import { logger } from '../log.js';
import { createPool, withTransaction, type DbPool } from './pool.js';

const MIGRATIONS_DIR = join(dirname(fileURLToPath(import.meta.url)), 'migrations');

const CREATE_REGISTRY = `
  CREATE TABLE IF NOT EXISTS schema_migrations (
    version    TEXT PRIMARY KEY,
    applied_at TIMESTAMPTZ NOT NULL DEFAULT now()
  )
`;

export interface MigrateResult {
  applied: string[];
  skipped: string[];
}

/**
 * Applies pending migrations in filename order. Each migration runs inside its
 * own transaction together with the registry insert, so a failure part-way
 * through leaves neither the schema change nor the version record behind.
 */
export async function migrate(pool: DbPool, dir: string = MIGRATIONS_DIR): Promise<MigrateResult> {
  await pool.query(CREATE_REGISTRY);

  const files = (await readdir(dir)).filter((f) => f.endsWith('.sql')).sort();
  const { rows } = await pool.query<{ version: string }>('SELECT version FROM schema_migrations');
  const done = new Set(rows.map((r) => r.version));

  const applied: string[] = [];
  const skipped: string[] = [];

  for (const file of files) {
    if (done.has(file)) {
      skipped.push(file);
      continue;
    }
    const sql = await readFile(join(dir, file), 'utf8');
    await withTransaction(pool, async (client) => {
      await client.query(sql);
      await client.query('INSERT INTO schema_migrations (version) VALUES ($1)', [file]);
    });
    applied.push(file);
    logger.info('migration applied', { version: file });
  }

  return { applied, skipped };
}

async function main(): Promise<void> {
  const config = loadConfig();
  const pool = createPool(config.databaseUrl);
  try {
    const result = await migrate(pool);
    logger.info('migrations complete', {
      applied: result.applied.length,
      skipped: result.skipped.length,
    });
  } finally {
    await pool.end();
  }
}

// Only run when invoked directly, so tests can import `migrate` freely.
if (process.argv[1] && process.argv[1].endsWith('migrate.js')) {
  main().catch((error: unknown) => {
    logger.error('migration failed', {
      error: error instanceof Error ? error.stack : String(error),
    });
    process.exitCode = 1;
  });
}
