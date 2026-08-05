import type { DbClient, DbPool } from './pool.js';

export type CursorPhase = 'backfill' | 'tail';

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
