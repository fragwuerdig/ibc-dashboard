import { startApi } from './api/server.js';
import { loadChains } from './config/chains.js';
import { loadConfig } from './config/env.js';
import { createPool } from './db/pool.js';
import { runIngestion } from './ingest/pipeline.js';
import { logger } from './log.js';

async function main(): Promise<void> {
  const config = loadConfig();
  const chains = loadChains();
  logger.info('starting', { role: config.role, chains: chains.map((c) => c.id) });

  const pool = createPool(config.databaseUrl);
  const shutdown = new AbortController();

  for (const signal of ['SIGINT', 'SIGTERM'] as const) {
    process.on(signal, () => {
      logger.info('shutdown signal received', { signal });
      shutdown.abort();
    });
  }

  const server = config.role === 'api' || config.role === 'both' ? startApi(pool, config) : null;

  try {
    if (config.role === 'ingest' || config.role === 'both') {
      // Each chain backfills and then tails on its own schedule, supervised
      // independently. Sequencing this globally meant one stuck chain kept
      // every other chain from ever following head.
      await runIngestion({ chains, config, pool, signal: shutdown.signal });
    } else {
      await new Promise<void>((resolve) => {
        if (shutdown.signal.aborted) resolve();
        else shutdown.signal.addEventListener('abort', () => resolve(), { once: true });
      });
    }
  } finally {
    server?.close();
    await pool.end();
  }
}

main().catch((error: unknown) => {
  logger.error('fatal', { error: error instanceof Error ? error.stack : String(error) });
  process.exitCode = 1;
});
