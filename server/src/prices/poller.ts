import type { DbPool } from '../db/pool.js';
import { logger } from '../log.js';
import { fetchPrices, type PriceFetchOptions } from './coingecko.js';

/**
 * Keeps denom_prices current.
 *
 * A failed refresh leaves the previous rows standing. The alternative --
 * clearing them -- would turn a provider outage into a dashboard reporting
 * zero spend, which is worse than reporting a slightly stale figure that
 * carries its own valuation timestamp.
 */

export async function refreshPrices(pool: DbPool, options: PriceFetchOptions = {}): Promise<number> {
  const prices = await fetchPrices(options);
  if (prices.size === 0) return 0;

  const values: unknown[] = [];
  const tuples = [...prices].map(([denom, price], n) => {
    const b = n * 3;
    values.push(denom, price.usd, price.decimals);
    return `($${b + 1},$${b + 2}::numeric,$${b + 3})`;
  });

  await pool.query(
    `INSERT INTO denom_prices (denom, usd, decimals)
     VALUES ${tuples.join(',')}
     ON CONFLICT (denom) DO UPDATE
       SET usd = EXCLUDED.usd, decimals = EXCLUDED.decimals, fetched_at = now()`,
    values,
  );
  return prices.size;
}

export interface PollerOptions extends PriceFetchOptions {
  intervalMs: number;
  signal?: AbortSignal;
}

/** Refreshes immediately, then on the interval, until the signal aborts. */
export function startPricePoller(pool: DbPool, options: PollerOptions): () => void {
  let stopped = false;

  const tick = async (): Promise<void> => {
    if (stopped || options.signal?.aborted) return;
    try {
      const count = await refreshPrices(pool, options);
      logger.info('prices refreshed', { denoms: count });
    } catch (error) {
      // Never rethrow out of the timer: a provider outage must not take the
      // process down, and the previous prices remain servable.
      logger.warn('price refresh failed, keeping previous values', {
        error: error instanceof Error ? error.message : String(error),
      });
    }
  };

  void tick();
  const timer = setInterval(() => void tick(), options.intervalMs);
  timer.unref?.();

  const stop = (): void => {
    stopped = true;
    clearInterval(timer);
  };
  options.signal?.addEventListener('abort', stop, { once: true });
  return stop;
}
