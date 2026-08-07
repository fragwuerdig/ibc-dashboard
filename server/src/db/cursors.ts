import type { DbClient, DbPool } from './pool.js';

/**
 * Ingestion phases, each with its own independent cursor.
 *
 * `capture` walks a chain and archives what it fetches; `derive` reads that
 * archive and rebuilds the tables Postgres serves. They advance separately,
 * which is why a chain can be fully captured while its cache is still
 * building -- and why the status page reports them as two components.
 *
 * Rows written by the retired `backfill` and `fees` phases may still exist in
 * the table. Nothing reads them: the archive is the source of truth, and
 * derivation rebuilds over whatever those phases left behind.
 */
export type CursorPhase = 'capture' | 'derive';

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

/**
 * Sends a phase back to the start of what the archive holds.
 *
 * Deletes the row rather than zeroing `last_height`, for two reasons. Zeroing
 * would not work: `writeCursor` advances with `GREATEST`, so a cursor can never
 * be moved backwards by writing to it. And derivation reads a missing cursor as
 * "begin at the first archived segment", where it would read zero as a position
 * before that segment and stop, waiting for capture to fill a hole that does
 * not exist. The coverage bounds the row also carried are rewritten by the next
 * `writeProgress`, which runs at the top of every derive pass.
 *
 * Only meaningful for `derive`: it rebuilds from the archive, so replaying it
 * is free. Resetting `capture` would re-crawl chains that have since pruned.
 */
export async function resetCursor(
  db: DbPool | DbClient,
  chainId: string,
  phase: CursorPhase,
): Promise<void> {
  await db.query('DELETE FROM chain_cursors WHERE chain_id = $1 AND phase = $2', [chainId, phase]);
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
