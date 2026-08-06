import { z } from 'zod';
import { DENOM_PRICE_IDS, pricedIds } from '../config/denoms.js';

/**
 * Current USD prices for the fee denominations.
 *
 * One request covers every denomination, which keeps the free tier's
 * unpublished rate limits comfortably out of reach at any sane refresh
 * interval.
 */

export const DEFAULT_PRICE_URL = 'https://api.coingecko.com/api/v3/simple/price';

/** Validated at the boundary for the same reason RPC responses are: an error
 *  page parsed as success would write nulls rather than fail visibly. */
const priceResponseSchema = z.record(z.object({ usd: z.number() }).partial());

export class PriceFetchError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'PriceFetchError';
  }
}

export interface PriceFetchOptions {
  baseUrl?: string;
  fetchImpl?: typeof fetch;
}

/** Denomination to USD value. Denominations the provider did not answer for
 *  are absent rather than zero -- a missing price is not a price of nothing. */
export async function fetchPrices(options: PriceFetchOptions = {}): Promise<Map<string, number>> {
  const baseUrl = options.baseUrl ?? DEFAULT_PRICE_URL;
  const doFetch = options.fetchImpl ?? fetch;

  const url = new URL(baseUrl);
  url.searchParams.set('ids', pricedIds().join(','));
  url.searchParams.set('vs_currencies', 'usd');

  let response: Response;
  try {
    response = await doFetch(url, { headers: { accept: 'application/json' } });
  } catch (error) {
    throw new PriceFetchError(`price request failed: ${String(error)}`);
  }

  if (!response.ok) {
    throw new PriceFetchError(`price request returned HTTP ${response.status}`);
  }

  const parsed = priceResponseSchema.safeParse(await response.json().catch(() => null));
  if (!parsed.success) {
    throw new PriceFetchError(`price response did not match the expected shape`);
  }

  const byDenom = new Map<string, number>();
  for (const [denom, id] of Object.entries(DENOM_PRICE_IDS)) {
    const usd = parsed.data[id]?.usd;
    if (usd !== undefined && Number.isFinite(usd)) byDenom.set(denom, usd);
  }
  return byDenom;
}
