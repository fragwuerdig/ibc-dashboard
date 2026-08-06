import type { DbClient, DbPool } from './pool.js';

/**
 * Ingestion phases, each with its own independent cursor.
 *
 * `fees` walks the same history as `backfill` but writes only transaction
 * fees, so it can be started, paused, and resumed without disturbing leg
 * ingestion or replaying correlation.
 */
export type CursorPhase = 'backfill' | 'tail' | 'fees';

/**
 * Ingestion progress. Written inside the same transaction as a window's rows,
 * so the cursor can never be ahead of the data it claims to cover -- a crash
 * rolls back both together and the window is simply redone.
 */

export async function readCursor(
  db: DbPool | DbClient,
  chainId: string,
  phase: CursorPhase,
): Promise<number | null> {
  const { rows } = await db.query<{ last_height: string }>(
    'SELECT last_height FROM chain_cursors WHERE chain_id = $1 AND phase = $2',
    [chainId, phase],
  );
  return rows.length > 0 ? Number(rows[0]!.last_height) : null;
}

/**
 * Records the coverage bounds a chain is working within.
 *
 * Kept next to the cursor so progress can be computed entirely from Postgres.
 * The head moves constantly, so this is refreshed on every coverage probe.
 */
export async function writeProgress(
  db: DbPool | DbClient,
  chainId: string,
  phase: CursorPhase,
  floorHeight: number,
  headHeight: number,
): Promise<void> {
  await db.query(
    `INSERT INTO chain_cursors (chain_id, phase, last_height, floor_height, head_height, updated_at)
     VALUES ($1, $2, $3, $3, $4, now())
     ON CONFLICT (chain_id, phase) DO UPDATE
       SET floor_height = EXCLUDED.floor_height,
           head_height  = EXCLUDED.head_height,
           updated_at   = now()`,
    [chainId, phase, floorHeight, headHeight],
  );
}

export async function writeCursor(
  db: DbPool | DbClient,
  chainId: string,
  phase: CursorPhase,
  height: number,
): Promise<void> {
  await db.query(
    `INSERT INTO chain_cursors (chain_id, phase, last_height, updated_at)
     VALUES ($1, $2, $3, now())
     ON CONFLICT (chain_id, phase)
     DO UPDATE SET last_height = GREATEST(chain_cursors.last_height, EXCLUDED.last_height),
                   updated_at = now()`,
    [chainId, phase, height],
  );
}
