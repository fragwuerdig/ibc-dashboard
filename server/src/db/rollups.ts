import type { DbClient } from './pool.js';
import type { PersistedLeg } from './legs.js';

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
