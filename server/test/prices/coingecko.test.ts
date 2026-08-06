import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { DENOM_META, metaFor, pricedIds } from '../../src/config/denoms.js';
import type { DbPool } from '../../src/db/pool.js';
import { fetchPrices, PriceFetchError } from '../../src/prices/coingecko.js';
import { refreshPrices } from '../../src/prices/poller.js';
import { setupDb, truncateAll } from '../db/helpers.js';

const pool: DbPool = await setupDb();

beforeEach(() => truncateAll(pool));
afterAll(() => pool.end());

const OK_BODY = {
  'terra-luna': { usd: 4.946e-5 },
  terrausd: { usd: 0.00496201 },
  osmosis: { usd: 0.02819537 },
  axelar: { usd: 0.03631919 },
  'usd-coin': { usd: 0.999457 },
};

function stubFetch(body: unknown, status = 200): typeof fetch {
  return (async () =>
    new Response(typeof body === 'string' ? body : JSON.stringify(body), {
      status,
      headers: { 'content-type': 'application/json' },
    })) as unknown as typeof fetch;
}

async function priceRows() {
  const { rows } = await pool.query(
    'SELECT denom, usd::text AS usd, decimals FROM denom_prices ORDER BY denom',
  );
  return rows;
}

describe('denomination mapping', () => {
  it('maps Terra Classic to Luna Classic, not the post-fork chain', () => {
    // terra-luna-2 trades orders of magnitude higher; confusing the two would
    // silently inflate every Terra Classic total.
    expect(metaFor('uluna')?.priceId).toBe('terra-luna');
    expect(Object.values(DENOM_META).map((m) => m.priceId)).not.toContain('terra-luna-2');
  });

  it('covers every denomination fees are actually paid in', () => {
    for (const denom of ['uluna', 'uosmo', 'uaxl', 'uusdc']) {
      expect(metaFor(denom), `${denom} should be priceable`).toBeTruthy();
    }
  });

  it('prices the ATOM trace Noble fees are paid in', () => {
    // Fees are stored under the denom the chain reports, and the price join
    // matches on that string, so the trace has to be mapped rather than uatom.
    const trace = 'ibc/EF48E6B1A1A19F47ECAEA62F5670C37C0580E86A9E88498B7E393EB6F49F33C0';
    expect(metaFor(trace)?.priceId).toBe('cosmos');
    expect(metaFor(trace)?.decimals).toBe(6);
  });

  it('returns nothing for an unmapped denomination', () => {
    expect(metaFor('weth-wei')).toBeUndefined();
  });

  it('requests each provider id once', () => {
    expect(pricedIds()).toHaveLength(new Set(pricedIds()).size);
  });
});

describe('fetchPrices', () => {
  it('returns one entry per denomination the provider answered for', async () => {
    const prices = await fetchPrices({ fetchImpl: stubFetch(OK_BODY) });

    expect(prices.get('uluna')?.usd).toBe(4.946e-5);
    expect(prices.get('uosmo')?.usd).toBe(0.02819537);
    expect(prices.get('uaxl')?.usd).toBe(0.03631919);
    expect(prices.get('uusdc')?.usd).toBe(0.999457);
  });

  it('carries the denomination decimals alongside the price', () => {
    // Without these the conversion applies a per-token price to base units.
    expect(metaFor('uluna')?.decimals).toBe(6);
  });

  it('omits a denomination the provider did not answer for', async () => {
    const partial = { osmosis: { usd: 0.028 } };
    const prices = await fetchPrices({ fetchImpl: stubFetch(partial) });

    expect(prices.get('uosmo')?.usd).toBe(0.028);
    expect(prices.has('uluna')).toBe(false);
  });

  it('requests every mapped id and asks for USD', async () => {
    let seen: URL | undefined;
    const fetchImpl = (async (input: URL) => {
      seen = input;
      return new Response(JSON.stringify(OK_BODY), { status: 200 });
    }) as unknown as typeof fetch;

    await fetchPrices({ fetchImpl });
    expect(seen?.searchParams.get('vs_currencies')).toBe('usd');
    expect(seen?.searchParams.get('ids')?.split(',').sort()).toEqual(pricedIds().sort());
  });

  it('throws on a non-200 response rather than reporting no prices', async () => {
    await expect(fetchPrices({ fetchImpl: stubFetch('rate limited', 429) })).rejects.toBeInstanceOf(
      PriceFetchError,
    );
  });

  it('throws on a body that does not match the expected shape', async () => {
    await expect(
      fetchPrices({ fetchImpl: stubFetch({ osmosis: { usd: 'not a number' } }) }),
    ).rejects.toBeInstanceOf(PriceFetchError);
  });

  it('throws when the request itself fails', async () => {
    const fetchImpl = (async () => {
      throw new Error('ECONNREFUSED');
    }) as unknown as typeof fetch;
    await expect(fetchPrices({ fetchImpl })).rejects.toBeInstanceOf(PriceFetchError);
  });
});

describe('refreshPrices', () => {
  it('writes one row per priced denomination, with its decimals', async () => {
    await refreshPrices(pool, { fetchImpl: stubFetch(OK_BODY) });

    const rows = await priceRows();
    expect(rows.map((r) => r.denom)).toEqual(['uaxl', 'uluna', 'uosmo', 'uusd', 'uusdc']);
    expect(rows.every((r) => r.decimals === 6)).toBe(true);
  });

  it('updates in place rather than inserting duplicates', async () => {
    await refreshPrices(pool, { fetchImpl: stubFetch(OK_BODY) });
    const before = await pool.query('SELECT fetched_at FROM denom_prices WHERE denom = $1', ['uosmo']);

    await refreshPrices(pool, { fetchImpl: stubFetch({ ...OK_BODY, osmosis: { usd: 0.05 } }) });

    const rows = await priceRows();
    expect(rows).toHaveLength(5);
    expect(rows.find((r) => r.denom === 'uosmo')?.usd).toBe('0.05');

    const after = await pool.query('SELECT fetched_at FROM denom_prices WHERE denom = $1', ['uosmo']);
    expect(after.rows[0].fetched_at >= before.rows[0].fetched_at).toBe(true);
  });

  it('leaves previous prices intact when the provider fails', async () => {
    await refreshPrices(pool, { fetchImpl: stubFetch(OK_BODY) });
    const before = await priceRows();

    await expect(refreshPrices(pool, { fetchImpl: stubFetch('down', 503) })).rejects.toThrow();

    // A provider outage must degrade freshness, never zero the totals.
    expect(await priceRows()).toEqual(before);
  });

  it('leaves an unanswered denomination at its previous value', async () => {
    await refreshPrices(pool, { fetchImpl: stubFetch(OK_BODY) });
    await refreshPrices(pool, { fetchImpl: stubFetch({ osmosis: { usd: 0.05 } }) });

    const rows = await priceRows();
    expect(rows.find((r) => r.denom === 'uosmo')?.usd).toBe('0.05');
    expect(rows.find((r) => r.denom === 'uluna')?.usd).toBe('0.00004946');
  });

  it('preserves the precision of a very small price', async () => {
    await refreshPrices(pool, { fetchImpl: stubFetch(OK_BODY) });
    const rows = await priceRows();
    // LUNC trades near 5e-5; rounding it to zero would erase the whole total.
    expect(Number(rows.find((r) => r.denom === 'uluna')?.usd)).toBeCloseTo(4.946e-5, 12);
  });
});
