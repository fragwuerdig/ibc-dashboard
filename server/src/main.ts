import { loadConfig } from './config/env.js';
import { loadChains } from './config/chains.js';
import { createPool } from './db/pool.js';
import { runBackfill } from './ingest/orchestrator.js';
import { logger } from './log.js';

async function main(): Promise<void> {
  const config = loadConfig();
  const chains = loadChains();
  logger.info('starting', { role: config.role, chains: chains.map((c) => c.id) });

  if (config.role === 'api') {
    // The API role ships with the HTTP unit. Failing loudly beats binding a
    // port that serves nothing.
    throw new Error('ROLE=api is not implemented yet; the HTTP API unit has not landed.');
  }

  const pool = createPool(config.databaseUrl);
  const shutdown = new AbortController();

  for (const signal of ['SIGINT', 'SIGTERM'] as const) {
    process.on(signal, () => {
      logger.info('shutdown signal received, finishing current window', { signal });
      shutdown.abort();
    });
  }

  try {
    await runBackfill({ chains, config, pool, signal: shutdown.signal });
    logger.info('backfill complete for all chains');
  } finally {
    await pool.end();
  }
}

main().catch((error: unknown) => {
  logger.error('fatal', { error: error instanceof Error ? error.stack : String(error) });
  process.exitCode = 1;
});
