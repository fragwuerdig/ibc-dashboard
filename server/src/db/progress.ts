import type { DbPool, DbClient } from './pool.js';

/** Samples older than this cannot describe current throughput. */
const RETAIN_MINUTES = 90;

/**
 * Records where a chain's cursor and head stood at this moment.
 *
 * Pruning runs on a small fraction of writes rather than every one: the table
 * is written on every committed window, and a delete per insert would cost
 * more than the samples are worth.
 */
export type ProgressComponent = 'capture' | 'derive';

export async function recordProgressSample(
  db: DbPool | DbClient,
  chainId: string,
  component: ProgressComponent,
  height: number,
  headHeight: number,
  random: () => number = Math.random,
): Promise<void> {
  await db.query(
    'INSERT INTO progress_samples (chain_id, component, height, head_height) VALUES ($1, $2, $3, $4)',
    [chainId, component, height, headHeight],
  );

  if (random() < 0.02) {
    await db.query(
      `DELETE FROM progress_samples WHERE sampled_at < now() - ($1 || ' minutes')::interval`,
      [String(RETAIN_MINUTES)],
    );
  }
}
