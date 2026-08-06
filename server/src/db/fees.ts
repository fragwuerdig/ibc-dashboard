import type { DecodedFee } from '../decode/events.js';
import type { DbClient } from './pool.js';

/**
 * Writes for relayer transaction fees.
 *
 * Mirrors insertLegs: a chunked multi-row INSERT whose RETURNING clause names
 * the rows that were actually inserted. That is what keeps the rollup
 * idempotent -- only new transactions bump the totals, so replaying a height
 * does not inflate what the dashboard reports as spend.
 */

const CHUNK = 500;

export interface PersistedFee extends DecodedFee {
  time: Date;
}

export async function insertFees(
  client: DbClient,
  fees: readonly PersistedFee[],
): Promise<PersistedFee[]> {
  const inserted: PersistedFee[] = [];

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

    const { rows } = await client.query<{ chain_id: string; tx_hash: string }>(
      `INSERT INTO relay_txs (chain_id, tx_hash, height, time, payer, fee, gas_wanted, gas_used)
       VALUES ${tuples.join(',')}
       ON CONFLICT (chain_id, tx_hash) DO NOTHING
       RETURNING chain_id, tx_hash`,
      values,
    );

    const keys = new Set(rows.map((r) => `${r.chain_id}|${r.tx_hash}`));
    for (const fee of chunk) {
      if (keys.has(`${fee.chainId}|${fee.txHash}`)) inserted.push(fee);
    }
  }

  return inserted;
}
