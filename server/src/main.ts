import { startApi } from './api/server.js';
import { loadChains } from './config/chains.js';
import { loadConfig } from './config/env.js';
import { createPool } from './db/pool.js';
import { CAPTURE_JOB } from './ingest/capture.js';
import { runDerive } from './ingest/derive.js';
import { runJob } from './ingest/pipeline.js';
import { logger } from './log.js';
import { startPricePoller } from './prices/poller.js';
import { startDenomRegistryPoller } from './denoms/registry.js';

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

  // Decimals for the denominations packets carry, so amounts are scaled from
  // a source rather than guessed from the denomination's shape. Same rule as
  // prices: only the read-serving role polls, and a failure leaves the stored
  // rows standing.
  const stopDenoms = server === null
    ? () => undefined
    : startDenomRegistryPoller(pool, {
        intervalMs: config.denomRegistryRefreshSeconds * 1000,
        baseUrl: config.denomRegistryUrl ?? undefined,
        signal: shutdown.signal,
      });

  let jobs: Promise<unknown>[] = [];

  try {
    if (config.role === 'ingest' || config.role === 'both') {
      const deps = { chains, config, pool, signal: shutdown.signal };

      // Capture walks each chain and archives what it fetches; derivation
      // rebuilds Postgres from that archive. They run together and advance
      // independently, so a slow rebuild never holds up capture -- which is
      // the half with a deadline, since the nodes prune continuously.
      jobs = [runJob(CAPTURE_JOB, deps), runDerive(deps)];
      await Promise.all(jobs);
    } else {
      await new Promise<void>((resolve) => {
        if (shutdown.signal.aborted) resolve();
        else shutdown.signal.addEventListener('abort', () => resolve(), { once: true });
      });
    }
  } finally {
    // One job failing must stop the others before the pool closes. Otherwise
    // their supervised loops keep retrying against a closed pool, burying the
    // real error under a stream of "cannot use a pool after end" and leaving
    // the process alive so nothing restarts it.
    shutdown.abort();
    await Promise.allSettled(jobs);

    stopPrices();
    stopDenoms();
    server?.close();
    await pool.end();
  }
}

main().catch((error: unknown) => {
  logger.error('fatal', { error: error instanceof Error ? error.stack : String(error) });
  process.exitCode = 1;
});
