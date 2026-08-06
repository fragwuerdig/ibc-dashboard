import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { getBinnedFees, getFeeTotals } from '../../src/api/routes.js';
import type { DbPool } from '../../src/db/pool.js';
import { setupDb, truncateAll } from '../db/helpers.js';

const pool: DbPool = await setupDb();

beforeEach(() => truncateAll(pool));
afterAll(() => pool.end());

const q = (search: string) => new URLSearchParams(search);

async function seedFees(
  rows: Array<{ day: string; chain: string; payer: string; denom: string; amount: string; txs?: number }>,
) {
  for (const row of rows) {
    await pool.query(
      `INSERT INTO daily_relay_fees (day, chain_id, payer, denom, amount, tx_count)
       VALUES ($1::date, $2, $3, $4, $5::numeric, $6)`,
      [row.day, row.chain, row.payer, row.denom, row.amount, row.txs ?? 1],
    );
  }
}

async function seedPrices(prices: Record<string, number>) {
  for (const [denom, usd] of Object.entries(prices)) {
    await pool.query(
      'INSERT INTO denom_prices (denom, usd, decimals) VALUES ($1, $2::numeric, 6)',
      [denom, usd],
    );
  }
}

function today(offsetDays = 0): string {
  const d = new Date();
  d.setUTCDate(d.getUTCDate() + offsetDays);
  return d.toISOString().slice(0, 10);
}

describe('getFeeTotals', () => {
  it('groups native spend by chain and denomination', async () => {
    await seedFees([
      { day: '2026-07-01', chain: 'columbus-5', payer: 'terra1a', denom: 'uluna', amount: '100' },
      { day: '2026-07-02', chain: 'columbus-5', payer: 'terra1a', denom: 'uluna', amount: '250' },
      { day: '2026-07-01', chain: 'osmosis-1', payer: 'osmo1a', denom: 'uosmo', amount: '40' },
    ]);

    const rows = await getFeeTotals(pool, q(''));
    expect(rows.map((r) => [r.chain_id, r.denom, r.amount])).toEqual([
      ['columbus-5', 'uluna', '350'],
      ['osmosis-1', 'uosmo', '40'],
    ]);
  });

  it('converts to USD at the cached price', async () => {
    await seedFees([
      { day: '2026-07-01', chain: 'osmosis-1', payer: 'osmo1a', denom: 'uosmo', amount: '1000' },
    ]);
    await seedPrices({ uosmo: 0.02 });

    const [row] = await getFeeTotals(pool, q(''));
    // 1000 base units of a 6-decimal token is 0.001 OSMO, so $0.00002 -- not
    // $20. Applying the per-token price to base units overstates by 10^6.
    expect(Number(row!.usd)).toBeCloseTo(0.00002, 12);
    expect(row!.priced_at).not.toBeNull();
  });

  it('returns a null USD for an unpriced denomination, never zero', async () => {
    // An unpriced denomination is unknown, not worthless. Reporting zero would
    // silently drop real spend out of the summary.
    await seedFees([
      { day: '2026-07-01', chain: 'osmosis-1', payer: 'osmo1a', denom: 'weth-wei', amount: '5' },
    ]);

    const [row] = await getFeeTotals(pool, q(''));
    expect(row!.usd).toBeNull();
    expect(row!.amount).toBe('5');
  });

  it('filters to the selected relayer', async () => {
    await seedFees([
      { day: '2026-07-01', chain: 'columbus-5', payer: 'terra1mine', denom: 'uluna', amount: '100' },
      { day: '2026-07-01', chain: 'columbus-5', payer: 'terra1other', denom: 'uluna', amount: '900' },
    ]);

    const rows = await getFeeTotals(pool, q('relayers=terra1mine'));
    expect(rows).toHaveLength(1);
    expect(rows[0]!.amount).toBe('100');
  });

  it('treats an empty relayers parameter as no filter', async () => {
    // The dashboard sends `relayers=` for "All Relayers"; matching nothing
    // would empty the page.
    await seedFees([
      { day: '2026-07-01', chain: 'columbus-5', payer: 'terra1mine', denom: 'uluna', amount: '100' },
      { day: '2026-07-01', chain: 'columbus-5', payer: 'terra1other', denom: 'uluna', amount: '900' },
    ]);

    expect((await getFeeTotals(pool, q('relayers=')))[0]!.amount).toBe('1000');
  });

  it('accepts several relayer addresses', async () => {
    await seedFees([
      { day: '2026-07-01', chain: 'columbus-5', payer: 'terra1a', denom: 'uluna', amount: '1' },
      { day: '2026-07-01', chain: 'osmosis-1', payer: 'osmo1a', denom: 'uosmo', amount: '2' },
      { day: '2026-07-01', chain: 'noble-1', payer: 'noble1z', denom: 'uusdc', amount: '9' },
    ]);

    const rows = await getFeeTotals(pool, q('relayers=terra1a,osmo1a'));
    expect(rows.map((r) => r.chain_id)).toEqual(['columbus-5', 'osmosis-1']);
  });

  it('filters by chain', async () => {
    await seedFees([
      { day: '2026-07-01', chain: 'columbus-5', payer: 'terra1a', denom: 'uluna', amount: '1' },
      { day: '2026-07-01', chain: 'osmosis-1', payer: 'osmo1a', denom: 'uosmo', amount: '2' },
    ]);

    const rows = await getFeeTotals(pool, q('chain=osmosis-1'));
    expect(rows).toHaveLength(1);
    expect(rows[0]!.chain_id).toBe('osmosis-1');
  });

  it('excludes days outside the requested range', async () => {
    await seedFees([
      { day: '2026-07-01', chain: 'columbus-5', payer: 'terra1a', denom: 'uluna', amount: '10' },
      { day: '2026-07-10', chain: 'columbus-5', payer: 'terra1a', denom: 'uluna', amount: '20' },
      { day: '2026-07-20', chain: 'columbus-5', payer: 'terra1a', denom: 'uluna', amount: '40' },
    ]);

    const start = Math.floor(Date.parse('2026-07-05T00:00:00Z') / 1000);
    const end = Math.floor(Date.parse('2026-07-15T00:00:00Z') / 1000);
    const rows = await getFeeTotals(pool, q(`timestampStart=${start}&timestampEnd=${end}`));

    expect(rows).toHaveLength(1);
    expect(rows[0]!.amount).toBe('20');
  });

  it('sums transaction counts alongside amounts', async () => {
    await seedFees([
      { day: '2026-07-01', chain: 'columbus-5', payer: 'terra1a', denom: 'uluna', amount: '10', txs: 3 },
      { day: '2026-07-02', chain: 'columbus-5', payer: 'terra1a', denom: 'uluna', amount: '10', txs: 4 },
    ]);

    expect((await getFeeTotals(pool, q('')))[0]!.tx_count).toBe('7');
  });

  it('returns amounts as strings so large values keep their precision', async () => {
    await seedFees([
      {
        day: '2026-07-01',
        chain: 'columbus-5',
        payer: 'terra1a',
        denom: 'uluna',
        amount: '45463137186441683964',
      },
    ]);

    expect((await getFeeTotals(pool, q('')))[0]!.amount).toBe('45463137186441683964');
  });

  it('scales base units out before applying the per-token price', async () => {
    // 12600 Terra Classic relays at the fixture's 18452874uluna each. At
    // LUNC's real order of magnitude this is a few dollars; without the
    // decimal scaling it reads as millions.
    await seedFees([
      {
        day: '2026-07-01',
        chain: 'columbus-5',
        payer: 'terra1a',
        denom: 'uluna',
        amount: '232506212400',
      },
    ]);
    await seedPrices({ uluna: 4.946e-5 });

    const [row] = await getFeeTotals(pool, q(''));
    expect(Number(row!.usd)).toBeCloseTo(11.5, 1);
  });

  it('returns nothing for a relayer that has never paid a fee', async () => {
    await seedFees([
      { day: '2026-07-01', chain: 'columbus-5', payer: 'terra1a', denom: 'uluna', amount: '1' },
    ]);

    expect(await getFeeTotals(pool, q('relayers=terra1nobody'))).toEqual([]);
  });

  it('returns an empty list when nothing has been indexed', async () => {
    expect(await getFeeTotals(pool, q(''))).toEqual([]);
  });
});

describe('getBinnedFees', () => {
  it('returns thirty days, zero-filled', async () => {
    const rows = await getBinnedFees(pool, q(''));

    expect(rows).toHaveLength(30);
    expect(rows.every((r) => r.usd === 0)).toBe(true);
    expect(rows[29]!.day).toBe(today());
  });

  it('reports USD spend on the day it happened', async () => {
    await seedFees([
      { day: today(-3), chain: 'osmosis-1', payer: 'osmo1a', denom: 'uosmo', amount: '1000' },
    ]);
    await seedPrices({ uosmo: 0.02 });

    const rows = await getBinnedFees(pool, q(''));
    const bucket = rows.find((r) => r.day === today(-3));
    expect(bucket?.usd).toBeCloseTo(0.00002, 12);
    expect(rows.filter((r) => r.usd > 0)).toHaveLength(1);
  });

  it('sums several denominations into one bar', async () => {
    await seedFees([
      { day: today(-1), chain: 'osmosis-1', payer: 'osmo1a', denom: 'uosmo', amount: '1000' },
      { day: today(-1), chain: 'columbus-5', payer: 'terra1a', denom: 'uluna', amount: '2000' },
    ]);
    await seedPrices({ uosmo: 0.02, uluna: 0.01 });

    const bucket = (await getBinnedFees(pool, q(''))).find((r) => r.day === today(-1));
    // 0.001 OSMO at $0.02 plus 0.002 LUNC at $0.01.
    expect(bucket?.usd).toBeCloseTo(0.00002 + 0.00002, 12);
  });

  it('filters to the selected relayer', async () => {
    await seedFees([
      { day: today(-1), chain: 'osmosis-1', payer: 'osmo1mine', denom: 'uosmo', amount: '1000' },
      { day: today(-1), chain: 'osmosis-1', payer: 'osmo1other', denom: 'uosmo', amount: '9000' },
    ]);
    await seedPrices({ uosmo: 0.02 });

    const bucket = (await getBinnedFees(pool, q('relayers=osmo1mine'))).find((r) => r.day === today(-1));
    expect(bucket?.usd).toBeCloseTo(0.00002, 12);
  });

  it('excludes spend older than the window', async () => {
    await seedFees([
      { day: today(-40), chain: 'osmosis-1', payer: 'osmo1a', denom: 'uosmo', amount: '1000' },
    ]);
    await seedPrices({ uosmo: 0.02 });

    expect((await getBinnedFees(pool, q(''))).every((r) => r.usd === 0)).toBe(true);
  });

  it('contributes nothing for an unpriced denomination rather than distorting the bar', async () => {
    await seedFees([
      { day: today(-1), chain: 'osmosis-1', payer: 'osmo1a', denom: 'weth-wei', amount: '5' },
      { day: today(-1), chain: 'osmosis-1', payer: 'osmo1a', denom: 'uosmo', amount: '1000' },
    ]);
    await seedPrices({ uosmo: 0.02 });

    const bucket = (await getBinnedFees(pool, q(''))).find((r) => r.day === today(-1));
    expect(bucket?.usd).toBeCloseTo(0.00002, 12);
  });

  it('returns usd as a number, matching the binned_txs contract shape', async () => {
    const rows = await getBinnedFees(pool, q(''));
    expect(typeof rows[0]!.usd).toBe('number');
    expect(typeof rows[0]!.day).toBe('string');
  });
});
