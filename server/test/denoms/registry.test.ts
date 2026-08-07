import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { getDenoms } from '../../src/api/routes.js';
import {
  AssetlistFetchError,
  fetchDenomRegistry,
  refreshDenomRegistry,
} from '../../src/denoms/registry.js';
import type { DbPool } from '../../src/db/pool.js';
import { setupDb, truncateAll } from '../db/helpers.js';

const pool: DbPool = await setupDb();

beforeEach(async () => {
  await truncateAll(pool);
  await pool.query('TRUNCATE denom_registry');
});
afterAll(() => pool.end());

const asset = (over: Record<string, unknown>) => ({
  symbol: 'X',
  decimals: 6,
  ...over,
});

function respondWith(body: unknown, ok = true, status = 200): typeof fetch {
  return (async () => ({
    ok,
    status,
    json: async () => body,
  })) as unknown as typeof fetch;
}

describe('fetchDenomRegistry', () => {
  it('reads decimals the micro convention would get wrong', async () => {
    // The three shapes that break a prefix heuristic: no prefix at all, a
    // "base" prefix, and a nano prefix.
    const rows = await fetchDenomRegistry({
      fetchImpl: respondWith({
        assets: [
          asset({ symbol: 'INJ', decimals: 18, sourceDenom: 'inj' }),
          asset({ symbol: 'CRO', decimals: 8, sourceDenom: 'basecro' }),
          asset({ symbol: 'HASH', decimals: 9, sourceDenom: 'nhash' }),
        ],
      }),
    });

    expect(rows).toEqual([
      { denom: 'inj', symbol: 'INJ', decimals: 18 },
      { denom: 'basecro', symbol: 'CRO', decimals: 8 },
      { denom: 'nhash', symbol: 'HASH', decimals: 9 },
    ]);
  });

  it('indexes an asset under both its source denom and its factory path', async () => {
    // A trace can end with either, so both must be keys.
    const rows = await fetchDenomRegistry({
      fetchImpl: respondWith({
        assets: [
          asset({
            symbol: 'NBZ',
            decimals: 6,
            sourceDenom: 'NBZ',
            coinMinimalDenom: 'factory/inj1abc/NBZ',
          }),
        ],
      }),
    });

    expect(rows.map((r) => r.denom).sort()).toEqual(['NBZ', 'factory/inj1abc/NBZ']);
  });

  it('indexes an asset under the name it had on the chain it came from', async () => {
    // A token arriving over an Ethereum light client is named by its ERC-20
    // contract address, which appears nowhere else in the list. Its decimals
    // are the counterparty's: the Osmosis representation can differ.
    const rows = await fetchDenomRegistry({
      fetchImpl: respondWith({
        assets: [
          asset({
            symbol: 'WBTC',
            decimals: 8,
            sourceDenom: 'factory/osmo1abc/wbtc',
            counterparty: [
              { sourceDenom: '0x2260fac5e5542a773aa44fbcfedf7c193bc2c599', symbol: 'WBTC', decimals: 8 },
            ],
          }),
        ],
      }),
    });

    expect(rows).toContainEqual({
      denom: '0x2260fac5e5542a773aa44fbcfedf7c193bc2c599',
      symbol: 'WBTC',
      decimals: 8,
    });
  });

  it('falls back to the asset when a counterparty omits its own metadata', async () => {
    const rows = await fetchDenomRegistry({
      fetchImpl: respondWith({
        assets: [
          asset({ symbol: 'FOO', decimals: 12, sourceDenom: 'ufoo', counterparty: [{ sourceDenom: '0xdead' }] }),
        ],
      }),
    });

    expect(rows).toContainEqual({ denom: '0xdead', symbol: 'FOO', decimals: 12 });
  });

  it('keeps the first entry when a denom appears twice', async () => {
    const rows = await fetchDenomRegistry({
      fetchImpl: respondWith({
        assets: [
          asset({ symbol: 'ATOM', decimals: 6, sourceDenom: 'uatom' }),
          asset({ symbol: 'ATOM.bridged', decimals: 6, sourceDenom: 'uatom' }),
        ],
      }),
    });

    expect(rows).toHaveLength(1);
    expect(rows[0]!.symbol).toBe('ATOM');
  });

  it('skips an asset carrying no denom at all', async () => {
    const rows = await fetchDenomRegistry({
      fetchImpl: respondWith({ assets: [asset({ symbol: 'GHOST', decimals: 6 })] }),
    });
    expect(rows).toEqual([]);
  });

  it('fails visibly on a non-ok response', async () => {
    await expect(
      fetchDenomRegistry({ fetchImpl: respondWith({}, false, 503) }),
    ).rejects.toThrow(AssetlistFetchError);
  });

  it('fails visibly when the body is not an assetlist', async () => {
    // An error page parsed as success would report a successful refresh that
    // wrote nothing.
    await expect(
      fetchDenomRegistry({ fetchImpl: respondWith({ error: 'not found' }) }),
    ).rejects.toThrow(AssetlistFetchError);
  });
});

describe('refreshDenomRegistry', () => {
  const assetlist = {
    assets: [
      asset({ symbol: 'INJ', decimals: 18, sourceDenom: 'inj' }),
      asset({ symbol: 'ATOM', decimals: 6, sourceDenom: 'uatom' }),
    ],
  };

  it('stores rows and serves them through the endpoint', async () => {
    await refreshDenomRegistry(pool, { fetchImpl: respondWith(assetlist) });

    const served = await getDenoms(pool);
    expect(served).toEqual([
      { denom: 'inj', symbol: 'INJ', decimals: 18 },
      { denom: 'uatom', symbol: 'ATOM', decimals: 6 },
    ]);
  });

  it('updates a changed entry in place', async () => {
    await refreshDenomRegistry(pool, { fetchImpl: respondWith(assetlist) });
    await refreshDenomRegistry(pool, {
      fetchImpl: respondWith({
        assets: [asset({ symbol: 'INJ', decimals: 12, sourceDenom: 'inj' })],
      }),
    });

    const served = await getDenoms(pool);
    expect(served.find((r) => r.denom === 'inj')!.decimals).toBe(12);
  });

  it('keeps a denom the list has stopped carrying', async () => {
    // Historical transfers in this dashboard still reference it, and losing
    // its decimals would make those amounts unreadable.
    await refreshDenomRegistry(pool, { fetchImpl: respondWith(assetlist) });
    await refreshDenomRegistry(pool, {
      fetchImpl: respondWith({
        assets: [asset({ symbol: 'ATOM', decimals: 6, sourceDenom: 'uatom' })],
      }),
    });

    expect((await getDenoms(pool)).map((r) => r.denom)).toContain('inj');
  });

  it('writes nothing when the list is empty', async () => {
    expect(await refreshDenomRegistry(pool, { fetchImpl: respondWith({ assets: [] }) })).toBe(0);
    expect(await getDenoms(pool)).toEqual([]);
  });
});
