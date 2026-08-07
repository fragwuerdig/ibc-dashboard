import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { insertFees } from '../../src/db/fees.js';
import { insertTransferFees } from '../../src/db/transferFees.js';
import { bumpFeeRollups } from '../../src/db/rollups.js';
import { withTransaction, type DbPool } from '../../src/db/pool.js';
import { makeFee, setupDb, truncateAll } from './helpers.js';

const pool: DbPool = await setupDb();

/** Writes go through a transaction, as they do in the ingester. */
function insertSenderFees(fees: Parameters<typeof insertTransferFees>[1]) {
  return withTransaction(pool, (client) => insertTransferFees(client, fees));
}

function insertRelayerFees(fees: Parameters<typeof insertFees>[1]) {
  return withTransaction(pool, async (client) => {
    await bumpFeeRollups(client, await insertFees(client, fees));
  });
}

beforeEach(async () => {
  await truncateAll(pool);
});

afterAll(async () => {
  await pool.end();
});

async function countRows(table: string): Promise<number> {
  const { rows } = await pool.query<{ n: string }>(`SELECT count(*)::text AS n FROM ${table}`);
  return Number(rows[0]!.n);
}

describe('sender fee storage', () => {
  it('round-trips coins, gas, and payer', async () => {
    await insertSenderFees([
      makeFee('columbus-5', {
        txHash: 'SENDTX1',
        payer: 'terra1sender',
        coins: [{ denom: 'uluna', amount: '4500000' }],
      }),
    ]);

    const { rows } = await pool.query(
      'SELECT chain_id, tx_hash, payer, fee, gas_wanted, gas_used FROM transfer_txs',
    );
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      chain_id: 'columbus-5',
      tx_hash: 'SENDTX1',
      payer: 'terra1sender',
      fee: [{ denom: 'uluna', amount: '4500000' }],
    });
    expect(Number(rows[0]!.gas_wanted)).toBe(200000);
    expect(Number(rows[0]!.gas_used)).toBe(150000);
  });

  it('keeps one row per transaction when the same records are written twice', async () => {
    const fees = [makeFee('columbus-5', { txHash: 'SENDTX1' })];

    await insertSenderFees(fees);
    await insertSenderFees(fees);

    expect(await countRows('transfer_txs')).toBe(1);
  });

  it('round-trips a multi-coin fee', async () => {
    await insertSenderFees([
      makeFee('columbus-5', {
        txHash: 'SENDTX2',
        coins: [
          { denom: 'uluna', amount: '4500000' },
          { denom: 'uusd', amount: '12' },
        ],
      }),
    ]);

    const { rows } = await pool.query<{ fee: Array<{ denom: string }> }>(
      'SELECT fee FROM transfer_txs',
    );
    expect(rows[0]!.fee).toHaveLength(2);
  });

  it('keeps an empty fee rather than rejecting the row', async () => {
    await insertSenderFees([makeFee('noble-1', { txHash: 'SENDTX3', coins: [] })]);
    expect(await countRows('transfer_txs')).toBe(1);
  });

  it('writes nothing into the relaying fee tables', async () => {
    // The whole reason this table exists separately: a sender fee must never
    // reach a figure that reports what a relayer spent.
    await insertSenderFees([
      makeFee('columbus-5', { txHash: 'SENDTX4', payer: 'terra1sender' }),
    ]);

    expect(await countRows('relay_txs')).toBe(0);
    expect(await countRows('daily_relay_fees')).toBe(0);
  });

  it('leaves relaying totals unchanged when both kinds land for the same chain and day', async () => {
    const relayer = makeFee('columbus-5', {
      txHash: 'RELAYTX1',
      payer: 'terra1relayer',
      coins: [{ denom: 'uluna', amount: '100' }],
    });
    await insertRelayerFees([relayer]);

    const before = await pool.query<{ amount: string }>(
      'SELECT amount::text AS amount FROM daily_relay_fees',
    );

    await insertSenderFees([
      makeFee('columbus-5', {
        txHash: 'SENDTX5',
        payer: 'terra1sender',
        coins: [{ denom: 'uluna', amount: '999999' }],
      }),
    ]);

    const after = await pool.query<{ amount: string }>(
      'SELECT amount::text AS amount FROM daily_relay_fees',
    );
    expect(after.rows).toEqual(before.rows);
    expect(after.rows[0]!.amount).toBe('100');
  });
});
