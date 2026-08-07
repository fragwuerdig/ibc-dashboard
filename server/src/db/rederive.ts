import { loadChains } from '../config/chains.js';
import { loadConfig } from '../config/env.js';
import { logger } from '../log.js';
import { readCursor, resetCursor, writeCursor } from './cursors.js';
import { createPool, withTransaction, type DbPool } from './pool.js';

/**
 * Rebuilds derived tables from the archive.
 *
 * The archive is the source of truth for everything Postgres holds, so a field
 * nobody thought to extract earlier is recovered by replaying it rather than
 * re-crawling chains that have since pruned. This is the supported way to ask
 * for that replay.
 *
 * It only moves the `derive` cursor. Resetting `capture` would send the
 * ingester back to nodes for history they no longer serve, which is why this
 * refuses to express it at all.
 *
 * Nothing is deleted. Every write on the derive path conflicts into a no-op and
 * rollups move only for genuinely new rows, so the tables stay queryable
 * throughout and the API keeps serving. A running indexer notices within one
 * poll, so no restart is needed.
 */

export interface RederiveResult {
  chainId: string;
  /** Where derivation stood before, or null when it had not started. */
  previousHeight: number | null;
  /** Where it will resume from: a height when one was given, the first
   *  archived segment otherwise. */
  fromHeight: number | null;
}

export async function resetDerive(
  pool: DbPool,
  chainIds: readonly string[],
  fromHeight?: number,
): Promise<RederiveResult[]> {
  const results: RederiveResult[] = [];

  for (const chainId of chainIds) {
    // Per chain rather than one transaction over all of them: a replay is
    // independent per chain, and a partial failure should leave the chains it
    // did reach reset rather than roll them all back.
    const result = await withTransaction(pool, async (client) => {
      const previousHeight = await readCursor(client, chainId, 'derive');
      // The row is deleted rather than lowered because `writeCursor` advances
      // with GREATEST and cannot move a cursor backwards. Derivation reads a
      // missing cursor as "start at the first archived segment"; a height of
      // zero would instead look like a position before that segment, and it
      // would stop, waiting for capture to fill a hole that does not exist.
      await resetCursor(client, chainId, 'derive');
      if (fromHeight !== undefined) await writeCursor(client, chainId, 'derive', fromHeight);

      // The throughput estimate on /status is the rate at which a component's
      // gap to its target is closing, measured across a window of samples. That
      // arithmetic assumes a cursor only moves forward. Sending it backwards
      // leaves samples describing a run that no longer exists, and the window
      // then reads "gap was nearly zero, gap is now millions" -- a replay
      // making excellent progress reports itself as falling behind until the
      // old samples age out. They describe the previous run, so they go with it.
      await client.query(
        `DELETE FROM progress_samples WHERE chain_id = $1 AND component = 'derive'`,
        [chainId],
      );

      return { chainId, previousHeight, fromHeight: fromHeight ?? null };
    });

    results.push(result);
    logger.info('derive cursor reset', result);
  }

  return results;
}

const USAGE = `Usage: node dist/db/rederive.js <chain-id...|--all> [--from <height>]

Replays the archive to rebuild derived tables. Only the derive cursor moves;
capture is never touched, so no chain is re-crawled.

  --all             every configured chain
  --from <height>   resume from this height instead of the archive's start,
                    which skips history you do not need rebuilt

Examples:
  node dist/db/rederive.js columbus-5
  node dist/db/rederive.js columbus-5 osmosis-1 --from 25000000
  node dist/db/rederive.js --all`;

export function parseArgs(
  argv: readonly string[],
  configured: readonly string[],
): { chainIds: string[]; fromHeight?: number } {
  const chainIds: string[] = [];
  let fromHeight: number | undefined;
  let all = false;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === '--all') {
      all = true;
    } else if (arg === '--from') {
      const value = Number(argv[++i]);
      if (!Number.isInteger(value) || value < 0) {
        throw new Error('--from needs a non-negative integer height');
      }
      fromHeight = value;
    } else if (arg.startsWith('-')) {
      throw new Error(`unknown option ${arg}`);
    } else {
      // Refusing an unconfigured chain rather than resetting nothing: a typo
      // that silently does no work reads as "the replay ran and found nothing".
      if (!configured.includes(arg)) {
        throw new Error(`unknown chain ${arg} -- configured: ${configured.join(', ')}`);
      }
      chainIds.push(arg);
    }
  }

  if (all && chainIds.length > 0) throw new Error('--all takes no chain arguments');
  if (!all && chainIds.length === 0) throw new Error('name at least one chain, or pass --all');

  return { chainIds: all ? [...configured] : chainIds, fromHeight };
}

async function main(): Promise<void> {
  const configured = loadChains().map((chain) => chain.id);

  let parsed;
  try {
    parsed = parseArgs(process.argv.slice(2), configured);
  } catch (error) {
    console.error(`${error instanceof Error ? error.message : String(error)}\n\n${USAGE}`);
    process.exitCode = 2;
    return;
  }

  const config = loadConfig();
  const pool = createPool(config.databaseUrl);
  try {
    const results = await resetDerive(pool, parsed.chainIds, parsed.fromHeight);
    logger.info('rederive scheduled', {
      chains: results.map((r) => r.chainId),
      from: parsed.fromHeight ?? 'archive start',
      note: 'the running indexer picks this up within one poll; no restart needed',
    });
  } finally {
    await pool.end();
  }
}

if (process.argv[1] && process.argv[1].endsWith('rederive.js')) {
  main().catch((error: unknown) => {
    logger.error('rederive failed', {
      error: error instanceof Error ? error.stack : String(error),
    });
    process.exitCode = 1;
  });
}
