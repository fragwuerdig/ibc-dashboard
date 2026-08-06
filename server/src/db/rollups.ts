import type { DbClient } from './pool.js';
import type { PersistedLeg } from './legs.js';
import type { PersistedFee } from './fees.js';

/**
 * Daily leg counts behind both aggregate endpoints.
 *
 * /api/v1/amount_txs carries no time filter, so answering it from relay_legs
 * would scan the whole table on every request. Days are UTC, matching the
 * dashboard's column labelling.
 *
 * Counts are bumped only from legs that were actually inserted, never from
 * legs merely offered -- that is what keeps replaying a height from inflating
 * the totals.
 */

export async function bumpRollups(
  client: DbClient,
  insertedLegs: readonly PersistedLeg[],
): Promise<void> {
  if (insertedLegs.length === 0) return;

  const counts = new Map<string, { day: string; chainId: string; relayer: string; legType: string; n: number }>();
  for (const leg of insertedLegs) {
    const day = leg.time.toISOString().slice(0, 10);
    const key = `${day}|${leg.chainId}|${leg.relayer}|${leg.legType}`;
    const existing = counts.get(key);
    if (existing) existing.n += 1;
    else counts.set(key, { day, chainId: leg.chainId, relayer: leg.relayer, legType: leg.legType, n: 1 });
  }

  const entries = [...counts.values()];
  const values: unknown[] = [];
  const tuples = entries.map((entry, n) => {
    const b = n * 5;
    values.push(entry.day, entry.chainId, entry.relayer, entry.legType, entry.n);
    return `($${b + 1}::date,$${b + 2},$${b + 3},$${b + 4}::leg_type,$${b + 5}::bigint)`;
  });

  await client.query(
    `INSERT INTO daily_leg_counts (day, chain_id, relayer, leg_type, leg_count)
     VALUES ${tuples.join(',')}
     ON CONFLICT (day, chain_id, relayer, leg_type)
     DO UPDATE SET leg_count = daily_leg_counts.leg_count + EXCLUDED.leg_count`,
    values,
  );
}

/** Recomputes every bucket from relay_legs. The equality of this result and
 *  the incrementally maintained one is what the rollup's correctness rests on. */
export async function rebuildRollups(client: DbClient): Promise<number> {
  await client.query('DELETE FROM daily_leg_counts');
  const { rowCount } = await client.query(
    `INSERT INTO daily_leg_counts (day, chain_id, relayer, leg_type, leg_count)
     SELECT (time AT TIME ZONE 'UTC')::date, chain_id, relayer, leg_type, COUNT(*)
     FROM relay_legs
     GROUP BY 1, 2, 3, 4`,
  );
  return rowCount ?? 0;
}

/**
 * Daily fee totals per denomination, behind both fee endpoints.
 *
 * One row per denomination because there is no single native total across
 * four tokens. `tx_count` is therefore per-denomination too: a multi-coin fee
 * increments it on each denomination's row, so summing the column across
 * denominations counts such a transaction more than once.
 *
 * A transaction whose fee is empty -- Noble emits `fee` as an empty string --
 * has no denomination to attribute and produces no rollup row. It is still
 * recorded in relay_txs, so a rebuild sees exactly what the incremental path
 * saw and the two stay equal.
 */
export async function bumpFeeRollups(
  client: DbClient,
  insertedFees: readonly PersistedFee[],
): Promise<void> {
  const totals = new Map<
    string,
    { day: string; chainId: string; payer: string; denom: string; amount: bigint; txs: number }
  >();

  for (const fee of insertedFees) {
    const day = fee.time.toISOString().slice(0, 10);
    for (const coin of fee.coins) {
      const key = `${day}|${fee.chainId}|${fee.payer}|${coin.denom}`;
      const existing = totals.get(key);
      if (existing) {
        existing.amount += BigInt(coin.amount);
        existing.txs += 1;
      } else {
        totals.set(key, {
          day,
          chainId: fee.chainId,
          payer: fee.payer,
          denom: coin.denom,
          amount: BigInt(coin.amount),
          txs: 1,
        });
      }
    }
  }

  const entries = [...totals.values()];
  if (entries.length === 0) return;

  const values: unknown[] = [];
  const tuples = entries.map((entry, n) => {
    const b = n * 6;
    values.push(entry.day, entry.chainId, entry.payer, entry.denom, entry.amount.toString(), entry.txs);
    return `($${b + 1}::date,$${b + 2},$${b + 3},$${b + 4},$${b + 5}::numeric,$${b + 6}::bigint)`;
  });

  await client.query(
    `INSERT INTO daily_relay_fees (day, chain_id, payer, denom, amount, tx_count)
     VALUES ${tuples.join(',')}
     ON CONFLICT (day, chain_id, payer, denom)
     DO UPDATE SET amount   = daily_relay_fees.amount + EXCLUDED.amount,
                   tx_count = daily_relay_fees.tx_count + EXCLUDED.tx_count`,
    values,
  );
}

/** Recomputes every fee bucket from relay_txs, expanding the fee array. Its
 *  equality with the incrementally maintained result is the correctness test. */
export async function rebuildFeeRollups(client: DbClient): Promise<number> {
  await client.query('DELETE FROM daily_relay_fees');
  const { rowCount } = await client.query(
    `INSERT INTO daily_relay_fees (day, chain_id, payer, denom, amount, tx_count)
     SELECT (t.time AT TIME ZONE 'UTC')::date,
            t.chain_id,
            t.payer,
            coin->>'denom',
            SUM((coin->>'amount')::numeric),
            COUNT(*)
     FROM relay_txs t, LATERAL jsonb_array_elements(t.fee) AS coin
     GROUP BY 1, 2, 3, 4`,
  );
  return rowCount ?? 0;
}
