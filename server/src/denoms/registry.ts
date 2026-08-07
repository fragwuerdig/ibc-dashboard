import { z } from 'zod';
import type { DbPool } from '../db/pool.js';
import { logger } from '../log.js';

/**
 * Decimals for the denominations packets actually carry.
 *
 * The dashboard's curated list covers what relayers pay fees in -- a handful.
 * Transfers carry hundreds, and the shape of a denomination does not reliably
 * say how to scale it: the "micro" convention makes `u` mean six, but `inj` is
 * eighteen with no prefix at all, `basecro` is eight, and a factory token's
 * name is whatever its creator chose. Guessing produces a number that is wrong
 * by orders of magnitude and looks exactly as confident as a right one.
 *
 * Osmosis' generated assetlist is used because it is one file rather than one
 * per chain, and because it already carries the two things needed here for both
 * origin denominations and factory paths.
 */

export const DEFAULT_ASSETLIST_URL =
  'https://raw.githubusercontent.com/osmosis-labs/assetlists/main/osmosis-1/generated/frontend/assetlist.json';

/** Validated at the boundary: an error page parsed as success would write
 *  nothing and report a successful refresh. */
const assetlistSchema = z.object({
  assets: z.array(
    z
      .object({
        symbol: z.string(),
        decimals: z.number().int().min(0).max(36),
        sourceDenom: z.string().optional(),
        coinMinimalDenom: z.string().optional(),
        /** Where the asset came from, including its name on that chain. */
        counterparty: z
          .array(
            z
              .object({
                sourceDenom: z.string().optional(),
                symbol: z.string().optional(),
                decimals: z.number().int().min(0).max(36).optional(),
              })
              .passthrough(),
          )
          .optional(),
      })
      .passthrough(),
  ),
});

export class AssetlistFetchError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'AssetlistFetchError';
  }
}

export interface RegistryFetchOptions {
  baseUrl?: string;
  fetchImpl?: typeof fetch;
}

export interface DenomMetaRow {
  denom: string;
  symbol: string;
  decimals: number;
}

export async function fetchDenomRegistry(
  options: RegistryFetchOptions = {},
): Promise<DenomMetaRow[]> {
  const url = options.baseUrl ?? DEFAULT_ASSETLIST_URL;
  const doFetch = options.fetchImpl ?? fetch;

  const response = await doFetch(url);
  if (!response.ok) {
    throw new AssetlistFetchError(`assetlist responded ${response.status}`);
  }

  const parsed = assetlistSchema.safeParse(await response.json());
  if (!parsed.success) {
    throw new AssetlistFetchError(`assetlist did not match the expected shape`);
  }

  const rows = new Map<string, DenomMetaRow>();
  // First entry wins throughout. The list is ordered with canonical assets
  // ahead of their bridged variants, and those variants share a source denom
  // while disagreeing about nothing that matters here.
  const add = (denom: string | undefined, symbol: string, decimals: number): void => {
    if (!denom || rows.has(denom)) return;
    rows.set(denom, { denom, symbol, decimals });
  };

  for (const asset of parsed.data.assets) {
    // An asset is reachable under both names: the origin chain's base denom
    // and, for factory tokens, the full factory path. Both are keys a trace
    // can end with.
    add(asset.sourceDenom, asset.symbol, asset.decimals);
    add(asset.coinMinimalDenom, asset.symbol, asset.decimals);

    // And under whatever it was called on the chain it came from. Tokens
    // arriving over an Ethereum light client carry their ERC-20 contract
    // address as the denomination -- `0x2260fac...` for WBTC -- which appears
    // nowhere else in the list. Their decimals are the counterparty's, not the
    // Osmosis representation's, since the two can differ.
    for (const peer of asset.counterparty ?? []) {
      add(peer.sourceDenom, peer.symbol ?? asset.symbol, peer.decimals ?? asset.decimals);
    }
  }

  return [...rows.values()];
}

const CHUNK = 500;

export async function refreshDenomRegistry(
  pool: DbPool,
  options: RegistryFetchOptions = {},
): Promise<number> {
  const rows = await fetchDenomRegistry(options);
  if (rows.length === 0) return 0;

  for (let i = 0; i < rows.length; i += CHUNK) {
    const chunk = rows.slice(i, i + CHUNK);
    const values: unknown[] = [];
    const tuples = chunk.map((row, n) => {
      const b = n * 3;
      values.push(row.denom, row.symbol, row.decimals);
      return `($${b + 1},$${b + 2},$${b + 3})`;
    });

    // Rows are updated in place and never deleted. An asset dropped from the
    // list upstream is still one this dashboard has historical transfers for,
    // and forgetting its decimals would make those amounts unreadable.
    await pool.query(
      `INSERT INTO denom_registry (denom, symbol, decimals)
       VALUES ${tuples.join(',')}
       ON CONFLICT (denom) DO UPDATE
         SET symbol = EXCLUDED.symbol,
             decimals = EXCLUDED.decimals,
             updated_at = now()`,
      values,
    );
  }

  return rows.length;
}

export interface RegistryPollerOptions extends RegistryFetchOptions {
  intervalMs: number;
  signal?: AbortSignal;
}

/** Refreshes immediately, then on the interval, until the signal aborts. */
export function startDenomRegistryPoller(
  pool: DbPool,
  options: RegistryPollerOptions,
): () => void {
  let stopped = false;

  const tick = async (): Promise<void> => {
    if (stopped || options.signal?.aborted) return;
    try {
      const count = await refreshDenomRegistry(pool, options);
      logger.info('denom registry refreshed', { denoms: count });
    } catch (error) {
      // Never rethrow out of the timer. The stored rows stay servable, and
      // decimals change about never -- a stale list is barely stale at all.
      logger.warn('denom registry refresh failed, keeping previous values', {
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
