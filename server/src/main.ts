import { startApi } from './api/server.js';
import { loadChains } from './config/chains.js';
import { loadConfig } from './config/env.js';
import { createPool } from './db/pool.js';
import { runBackfill } from './ingest/orchestrator.js';
import { runTailers } from './ingest/tailer.js';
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
      // Backfill first, then follow the head. A chain that fails backfill is
      // not tailed -- tailing from a broken cursor would leave a permanent gap.
      const outcomes = await runBackfill({ chains, config, pool, signal: shutdown.signal });
      const complete = outcomes.filter((o) => o.status === 'complete').map((o) => o.chainId);
      logger.info('backfill finished', { outcomes });

      if (!shutdown.signal.aborted && complete.length > 0) {
        await runTailers({
          chains: chains.filter((c) => complete.includes(c.id)),
          config,
          pool,
          signal: shutdown.signal,
        });
      }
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
