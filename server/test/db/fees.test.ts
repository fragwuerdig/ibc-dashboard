import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { insertFees } from '../../src/db/fees.js';
import { bumpFeeRollups, rebuildFeeRollups } from '../../src/db/rollups.js';
import { withTransaction, type DbPool } from '../../src/db/pool.js';
import { makeFee, setupDb, truncateAll } from './helpers.js';

const pool: DbPool = await setupDb();

afterAll(async () => {
  await pool.end();
});

beforeEach(async () => {
  await truncateAll(pool);
});

/** Writes go through a transaction, as they do in the ingester. */
function insert(fees: Parameters<typeof insertFees>[1]) {
  return withTransaction(pool, (client) => insertFees(client, fees));
}

function bump(fees: Parameters<typeof bumpFeeRollups>[1]) {
  return withTransaction(pool, (client) => bumpFeeRollups(client, fees));
}

async function rollupRows() {
  const { rows } = await pool.query(
    `SELECT day::text AS day, chain_id, payer, denom, amount::text AS amount, tx_count::int AS tx_count
     FROM daily_relay_fees ORDER BY day, chain_id, denom, payer`,
  );
  return rows;
}

describe('insertFees', () => {
  it('returns only the rows that were newly inserted', async () => {
    const first = makeFee('columbus-5', { txHash: 'AAA' });
    const second = makeFee('columbus-5', { txHash: 'BBB' });

    expect(await insert([first, second])).toHaveLength(2);
    expect(await insert([first, second])).toHaveLength(0);

    const { rows } = await pool.query('SELECT COUNT(*)::int AS n FROM relay_txs');
    expect(rows[0].n).toBe(2);
  });

  it('stores fee coins, gas, and payer as given', async () => {
    await insert([
      makeFee('osmosis-1', {
        txHash: 'CCC',
        payer: 'osmo1relayer',
        coins: [{ denom: 'uosmo', amount: '50432' }],
        gasWanted: 922638,
        gasUsed: 468748,
      }),
    ]);

    const { rows } = await pool.query(
      'SELECT payer, fee, gas_wanted::int AS gas_wanted, gas_used::int AS gas_used FROM relay_txs',
    );
    expect(rows[0]).toMatchObject({ payer: 'osmo1relayer', gas_wanted: 922638, gas_used: 468748 });
    expect(rows[0].fee).toEqual([{ denom: 'uosmo', amount: '50432' }]);
  });

  it('stores null gas when the node omitted it', async () => {
    await insert([makeFee('noble-1', { gasWanted: null, gasUsed: null })]);
    const { rows } = await pool.query('SELECT gas_wanted, gas_used FROM relay_txs');
    expect(rows[0]).toEqual({ gas_wanted: null, gas_used: null });
  });

  it('preserves an amount beyond the safe integer range', async () => {
    await insert([
      makeFee('columbus-5', { coins: [{ denom: 'uluna', amount: '45463137186441683964' }] }),
    ]);
    const { rows } = await pool.query('SELECT fee FROM relay_txs');
    expect(rows[0].fee[0].amount).toBe('45463137186441683964');
  });
});

describe('bumpFeeRollups', () => {
  it('accumulates spend per day, chain, payer, and denomination', async () => {
    const fees = [
      makeFee('columbus-5', { coins: [{ denom: 'uluna', amount: '100' }] }),
      makeFee('columbus-5', { coins: [{ denom: 'uluna', amount: '250' }] }),
    ];
    await bump(await insert(fees));

    expect(await rollupRows()).toEqual([
      {
        day: '2026-07-01',
        chain_id: 'columbus-5',
        payer: 'terra1relayer',
        denom: 'uluna',
        amount: '350',
        tx_count: 2,
      },
    ]);
  });

  it('leaves totals unchanged when a window is replayed', async () => {
    const fees = [makeFee('columbus-5', { txHash: 'DUP', coins: [{ denom: 'uluna', amount: '100' }] })];

    await bump(await insert(fees));
    await bump(await insert(fees));

    const rows = await rollupRows();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ amount: '100', tx_count: 1 });
  });

  it('splits a multi-coin fee across one row per denomination', async () => {
    await bump(
      await insert([
        makeFee('columbus-5', {
          coins: [
            { denom: 'uluna', amount: '100' },
            { denom: 'uusd', amount: '7' },
          ],
        }),
      ]),
    );

    const rows = await rollupRows();
    expect(rows).toHaveLength(2);
    expect(rows.map((r) => [r.denom, r.amount])).toEqual([
      ['uluna', '100'],
      ['uusd', '7'],
    ]);
  });

  it('keeps an explicit zero fee as a row rather than dropping it', async () => {
    await bump(
      await insert([makeFee('noble-1', { coins: [{ denom: 'uusdc', amount: '0' }] })]),
    );

    const rows = await rollupRows();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ denom: 'uusdc', amount: '0', tx_count: 1 });
  });

  it('produces no rollup row for a transaction with an empty fee', async () => {
    // Noble emits `fee` as an empty string. There is no denomination to
    // attribute, but the transaction is still recorded.
    await bump(await insert([makeFee('noble-1', { coins: [] })]));

    expect(await rollupRows()).toHaveLength(0);
    const { rows } = await pool.query('SELECT COUNT(*)::int AS n FROM relay_txs');
    expect(rows[0].n).toBe(1);
  });

  it('keeps two payers on the same chain and day in separate rows', async () => {
    await bump(
      await insert([
        makeFee('columbus-5', { payer: 'terra1alice', coins: [{ denom: 'uluna', amount: '10' }] }),
        makeFee('columbus-5', { payer: 'terra1bob', coins: [{ denom: 'uluna', amount: '20' }] }),
      ]),
    );

    const rows = await rollupRows();
    expect(rows).toHaveLength(2);
    expect(rows.map((r) => [r.payer, r.amount])).toEqual([
      ['terra1alice', '10'],
      ['terra1bob', '20'],
    ]);
  });

  it('separates days in UTC', async () => {
    await bump(
      await insert([
        makeFee('columbus-5', { time: new Date('2026-07-01T23:59:59Z'), coins: [{ denom: 'uluna', amount: '1' }] }),
        makeFee('columbus-5', { time: new Date('2026-07-02T00:00:01Z'), coins: [{ denom: 'uluna', amount: '2' }] }),
      ]),
    );

    const { rows } = await pool.query(
      'SELECT day::text AS day, amount::text AS amount FROM daily_relay_fees ORDER BY day',
    );
    expect(rows).toEqual([
      { day: '2026-07-01', amount: '1' },
      { day: '2026-07-02', amount: '2' },
    ]);
  });
});

describe('rebuildFeeRollups', () => {
  it('reproduces the incrementally maintained totals exactly', async () => {
    const fees = [
      makeFee('columbus-5', { coins: [{ denom: 'uluna', amount: '100' }] }),
      makeFee('columbus-5', { coins: [{ denom: 'uluna', amount: '250' }] }),
      makeFee('osmosis-1', { payer: 'osmo1relayer', coins: [{ denom: 'uosmo', amount: '99' }] }),
      makeFee('columbus-5', {
        coins: [
          { denom: 'uluna', amount: '5' },
          { denom: 'uusd', amount: '3' },
        ],
      }),
      makeFee('noble-1', { coins: [] }),
      makeFee('columbus-5', {
        time: new Date('2026-07-02T10:00:00Z'),
        coins: [{ denom: 'uluna', amount: '7' }],
      }),
    ];

    await bump(await insert(fees));
    const incremental = await rollupRows();

    await withTransaction(pool, (c) => rebuildFeeRollups(c));
    expect(await rollupRows()).toEqual(incremental);
  });

  it('clears buckets that no longer have backing transactions', async () => {
    await bump(
      await insert([makeFee('columbus-5', { coins: [{ denom: 'uluna', amount: '5' }] })]),
    );
    await pool.query('DELETE FROM relay_txs');

    await withTransaction(pool, (c) => rebuildFeeRollups(c));
    expect(await rollupRows()).toHaveLength(0);
  });
});
