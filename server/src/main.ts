import { startApi } from './api/server.js';
import { loadChains } from './config/chains.js';
import { loadConfig } from './config/env.js';
import { createPool } from './db/pool.js';
import { runFeeBackfill } from './ingest/fees.js';
import { runIngestion } from './ingest/pipeline.js';
import { logger } from './log.js';
import { startPricePoller } from './prices/poller.js';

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

  // Prices are cached in Postgres so no request touches a provider on the read
  // path, the same rule that keeps RPC nodes off it.
  //
  // Only the read-serving role polls. The indexer and the API run as separate
  // containers against one database, so polling in both would double the
  // provider calls to write the same rows.
  const stopPrices = server === null
    ? () => undefined
    : startPricePoller(pool, {
        intervalMs: config.priceRefreshSeconds * 1000,
        baseUrl: config.priceApiUrl ?? undefined,
        signal: shutdown.signal,
      });

  try {
    if (config.role === 'ingest' || config.role === 'both') {
      const deps = { chains, config, pool, signal: shutdown.signal };

      // Each chain backfills and then tails on its own schedule, supervised
      // independently. Sequencing this globally meant one stuck chain kept
      // every other chain from ever following head.
      //
      // Fee recovery runs alongside rather than before: it walks history the
      // leg phase has already covered, so it must never delay following head.
      await Promise.all([
        runIngestion(deps),
        config.feeBackfill ? runFeeBackfill(deps) : Promise.resolve([]),
      ]);
    } else {
      await new Promise<void>((resolve) => {
        if (shutdown.signal.aborted) resolve();
        else shutdown.signal.addEventListener('abort', () => resolve(), { once: true });
      });
    }
  } finally {
    stopPrices();
    server?.close();
    await pool.end();
  }
}

main().catch((error: unknown) => {
  logger.error('fatal', { error: error instanceof Error ? error.stack : String(error) });
  process.exitCode = 1;
});
