import type { DbPool, DbClient } from './pool.js';

export interface IngestGap {
  chain_id: string;
  from_height: string;
  to_height: string;
  reason: string;
  attempts: number;
  first_seen: Date;
  last_seen: Date;
}

/**
 * Records a height range the indexer could not ingest.
 *
 * Re-encountering the same range bumps the attempt count rather than creating
 * a duplicate, so a repeatedly-failing range is visible as one entry that is
 * getting worse rather than a flood of rows.
 */
export async function recordGap(
  db: DbPool | DbClient,
  chainId: string,
  fromHeight: number,
  toHeight: number,
  reason: string,
): Promise<void> {
  await db.query(
    `INSERT INTO ingest_gaps (chain_id, from_height, to_height, reason)
     VALUES ($1, $2, $3, $4)
     ON CONFLICT (chain_id, from_height, to_height) DO UPDATE
       SET attempts = ingest_gaps.attempts + 1,
           last_seen = now(),
           reason = EXCLUDED.reason,
           resolved_at = NULL`,
    [chainId, fromHeight, toHeight, reason.slice(0, 500)],
  );
}

export async function listOpenGaps(db: DbPool | DbClient, chainId?: string): Promise<IngestGap[]> {
  const { rows } = await db.query<IngestGap>(
    `SELECT chain_id, from_height, to_height, reason, attempts, first_seen, last_seen
     FROM ingest_gaps
     WHERE resolved_at IS NULL ${chainId ? 'AND chain_id = $1' : ''}
     ORDER BY chain_id, from_height`,
    chainId ? [chainId] : [],
  );
  return rows;
}

export async function resolveGap(
  db: DbPool | DbClient,
  chainId: string,
  fromHeight: number,
  toHeight: number,
): Promise<void> {
  await db.query(
    `UPDATE ingest_gaps SET resolved_at = now()
     WHERE chain_id = $1 AND from_height = $2 AND to_height = $3`,
    [chainId, fromHeight, toHeight],
  );
}
