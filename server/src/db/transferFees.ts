import type { DbClient } from './pool.js';
import type { PersistedFee } from './fees.js';

/**
 * Writes for what senders pay to start a transfer.
 *
 * Mirrors `insertFees` in shape but not in consequence: these rows feed no
 * rollup and no total. They are read one packet at a time by the cycle view,
 * which is why there is no `RETURNING` clause here -- nothing downstream needs
 * to know which rows were new.
 *
 * The separation from `relay_txs` is the point. See
 * `migrations/008_transfer_txs.sql`.
 */

const CHUNK = 500;

export async function insertTransferFees(
  client: DbClient,
  fees: readonly PersistedFee[],
): Promise<void> {
  for (let i = 0; i < fees.length; i += CHUNK) {
    const chunk = fees.slice(i, i + CHUNK);
    const values: unknown[] = [];
    const tuples = chunk.map((fee, n) => {
      const b = n * 8;
      values.push(
        fee.chainId, fee.txHash, fee.height, fee.time, fee.payer,
        JSON.stringify(fee.coins), fee.gasWanted, fee.gasUsed,
      );
      return `($${b + 1},$${b + 2},$${b + 3},$${b + 4},$${b + 5},$${b + 6}::jsonb,$${b + 7},$${b + 8})`;
    });

    await client.query(
      `INSERT INTO transfer_txs (chain_id, tx_hash, height, time, payer, fee, gas_wanted, gas_used)
       VALUES ${tuples.join(',')}
       ON CONFLICT (chain_id, tx_hash) DO NOTHING`,
      values,
    );
  }
}
