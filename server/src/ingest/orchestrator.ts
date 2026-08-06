import type { ChainConfig } from '../config/chains.js';
import type { AppConfig } from '../config/env.js';
import { decodeTx, type PacketKey } from '../decode/events.js';
import { readCursor, writeCursor, writeProgress, type CursorPhase } from '../db/cursors.js';
import { insertFees } from '../db/fees.js';
import { attachTimes, insertLegs, insertSends } from '../db/legs.js';
import { withTransaction, type DbPool } from '../db/pool.js';
import { bumpFeeRollups, bumpRollups } from '../db/rollups.js';
import {
  deriveTransfersForKeys,
  deriveUnresolvedTransfers,
  rebuildChannelPeers,
} from '../db/transfers.js';
import { recordGap } from '../db/gaps.js';
import { recordProgressSample } from '../db/progress.js';
import { logger } from '../log.js';
import { CircuitOpenError, RpcClient, RpcError } from '../rpc/client.js';
import {
  IBC_ACTIONS,
  fetchBlockTimes,
  probeCoverage,
  txSearchAll,
  type HeightWindow,
} from '../rpc/queries.js';
import type { RpcTx } from '../rpc/schemas.js';

/** Result counts per window, used to size the next one. */
const WIDEN_BELOW = 200;
const NARROW_ABOVE = 3_000;
const MIN_WINDOW = 500;
const MAX_WINDOW = 400_000;

/**
 * Windows between topology refreshes.
 *
 * Relearning the channel map costs a scan of both raw tables, so it does not
 * belong on the per-window path -- that is what made backfill decay. Running
 * it periodically is enough because `channel_peers` only ever supplies
 * `to_chain` for a send whose receive leg is never indexed at all: any send
 * that does get its leg is re-derived from the leg itself when it lands, and
 * reads the destination chain straight off it.
 */
const PEERS_REFRESH_WINDOWS = 100;

export interface BackfillDeps {
  chains: readonly ChainConfig[];
  config: AppConfig;
  pool: DbPool;
  signal?: AbortSignal;
  /** Injectable so tests can drive a stubbed transport. */
  makeClient?: (chain: ChainConfig) => RpcClient;
}

export type ChainOutcome =
  | { chainId: string; status: 'complete'; lastHeight: number }
  | { chainId: string; status: 'stopped'; lastHeight: number }
  | { chainId: string; status: 'failed'; lastHeight: number; error: string };

/**
 * Backfills every chain concurrently.
 *
 * Chains are independent by design: a node that is down or slow stalls only
 * its own task, and the others keep committing. Failures are captured per
 * chain rather than thrown, so one bad node cannot abort the run.
 */
export async function runBackfill(deps: BackfillDeps): Promise<ChainOutcome[]> {
  const ordered = [...deps.chains].sort((a, b) => a.backfillPriority - b.backfillPriority);

  return Promise.all(
    ordered.map(async (chain): Promise<ChainOutcome> => {
      const client = (deps.makeClient ?? defaultClient(deps.config))(chain);
      try {
        return await backfillChain(chain, client, deps);
      } catch (error) {
        const lastHeight = (await readCursor(deps.pool, chain.id, 'backfill')) ?? chain.floorHeight;
        const message = error instanceof Error ? error.message : String(error);
        logger.error('chain backfill failed', { chain: chain.id, error: message });
        return { chainId: chain.id, status: 'failed', lastHeight, error: message };
      }
    }),
  );
}

function defaultClient(config: AppConfig) {
  return (chain: ChainConfig): RpcClient =>
    new RpcClient({
      chainId: chain.id,
      baseUrl: chain.rpcUrl,
      concurrency: config.rpcConcurrency,
      maxRetries: config.rpcMaxRetries,
    });
}

/** One window's transactions, deduplicated, with the block time of every
 *  height they landed in. */
export interface FetchedWindow {
  txs: RpcTx[];
  times: Map<number, Date>;
}

/**
 * What a walk does with one height window, after the walk has fetched it.
 *
 * Processors take no client. The walk owns the only path transactions enter
 * the system by, which is what lets it archive everything it fetches without
 * depending on each processor remembering to.
 */
export type WindowProcessor = (
  chain: ChainConfig,
  deps: BackfillDeps,
  bounds: HeightWindow,
  fetched: FetchedWindow,
) => Promise<void>;

export interface WalkOptions {
  /** Status probes used to determine servable coverage. Backfill samples
   *  several to detect a load-balanced endpoint; tailing repeats often enough
   *  that one is enough. */
  coverageSamples?: number;
  /** Suppresses the start/complete pair, which is noise when polling. */
  quiet?: boolean;
  /** Cursor phase this walk commits under. Phases advance independently, so a
   *  second pass over the same history neither reads nor moves the first's. */
  phase?: CursorPhase;
  /** Defaults to the leg-and-send processor. */
  processWindow?: WindowProcessor;
}

export async function backfillChain(
  chain: ChainConfig,
  client: RpcClient,
  deps: BackfillDeps,
  options: WalkOptions = {},
): Promise<ChainOutcome> {
  return walkChain(chain, client, deps, options);
}

/**
 * Walks a chain's reachable history one window at a time.
 *
 * Everything here is phase-agnostic. `progress_samples` is the one exception:
 * it carries no phase column and feeds the catch-up estimate on /status, so
 * only the backfill phase records into it. A second phase sampling the same
 * table would interleave two unrelated cursor positions and make the estimate
 * meaningless.
 */
export async function walkChain(
  chain: ChainConfig,
  client: RpcClient,
  deps: BackfillDeps,
  options: WalkOptions = {},
): Promise<ChainOutcome> {
  const phase = options.phase ?? 'backfill';
  const processWindow = options.processWindow ?? processLegWindow;
  const coverage = await probeCoverage(client, options.coverageSamples ?? 5);

  if (coverage.loadBalanced) {
    // Depth is capped at the shallowest backend so no window can land on a
    // node that has pruned it and return an empty result we would record as
    // "no activity".
    logger.warn('endpoint load-balanced across differing retention windows', {
      chain: chain.id,
      usableFloor: coverage.floor,
    });
  }

  // The configured floor was measured earlier; the node has pruned past it by
  // now, so the node's own answer wins.
  const floor = Math.max(chain.floorHeight, coverage.floor);
  const head = coverage.head;
  const stopAt = deps.config.backfillStopHeight
    ? Math.min(head, deps.config.backfillStopHeight)
    : head;

  let cursor = (await readCursor(deps.pool, chain.id, phase)) ?? floor;
  if (cursor < floor) cursor = floor;

  // Persist the bounds so progress is computable from Postgres alone.
  await writeProgress(deps.pool, chain.id, phase, floor, head);

  let window = deps.config.backfillWindow;
  let windowsDone = 0;

  if (!options.quiet) {
    logger.info('walk starting', {
      chain: chain.id,
      phase,
      cursor,
      stopAt,
      floor,
      loadBalanced: coverage.loadBalanced,
    });
  }

  while (cursor < stopAt) {
    if (deps.signal?.aborted) {
      logger.info('walk stopped', { chain: chain.id, phase, cursor });
      return { chainId: chain.id, status: 'stopped', lastHeight: cursor };
    }

    const bounds: HeightWindow = { minHeight: cursor, maxHeight: Math.min(cursor + window, stopAt) };
    const found = await ingestRange(chain, client, deps, bounds, processWindow);

    // Advanced unconditionally: any sub-range that could not be ingested has
    // been recorded in ingest_gaps, so progress does not depend on every
    // range being ingestable.
    await writeCursor(deps.pool, chain.id, phase, bounds.maxHeight);
    // progress_samples has no phase column and feeds the /status estimate, so
    // only the backfill phase samples into it.
    if (phase === 'backfill') {
      await recordProgressSample(deps.pool, chain.id, bounds.maxHeight, head);
    }

    cursor = bounds.maxHeight;
    window = nextWindow(window, found);

    // Topology is derived from legs and sends, which only the leg processor
    // writes. Refreshing it on a phase that writes neither would pay the scan
    // for nothing.
    if (phase === 'backfill' && (windowsDone += 1) % PEERS_REFRESH_WINDOWS === 0) {
      await withTransaction(deps.pool, async (dbClient) => {
        await rebuildChannelPeers(dbClient);
        await deriveUnresolvedTransfers(dbClient);
      });
    }

    logger.info('window committed', {
      chain: chain.id,
      phase,
      from: bounds.minHeight,
      to: bounds.maxHeight,
      txs: found,
      nextWindow: window,
      remaining: stopAt - cursor,
    });
  }

  // Heartbeat. A chain that has caught up processes no windows and would
  // otherwise show an ever-growing cursor age, making a healthy chain
  // indistinguishable from a stalled one. The height is unchanged; only the
  // timestamp moves, so this records "last checked" rather than "last
  // advanced".
  await writeCursor(deps.pool, chain.id, phase, cursor);

  if (!options.quiet) logger.info('walk complete', { chain: chain.id, phase, height: cursor });
  return { chainId: chain.id, status: 'complete', lastHeight: cursor };
}

/** Smallest range worth isolating before giving up on it. */
export const MIN_ISOLATION = 128;

/**
 * Ingests a range, narrowing on failure to contain the damage.
 *
 * Some ranges genuinely cannot be read: Osmosis's tx index does not cover the
 * earliest blocks its store retains, and querying them crashes the node with a
 * nil pointer dereference. Failing the whole chain over that would abandon 17
 * million usable heights for the sake of 25 thousand broken ones.
 *
 * So a failing range is bisected until the unreadable part is isolated to
 * within MIN_ISOLATION heights, and only that part is recorded as a gap. The
 * readable remainder is ingested normally.
 *
 * Only source-side failures are contained this way. A database failure means
 * the range was never written and would produce a spurious gap record, so it
 * propagates and lets the supervisor retry the whole chain.
 */
async function ingestRange(
  chain: ChainConfig,
  client: RpcClient,
  deps: BackfillDeps,
  bounds: HeightWindow,
  processWindow: WindowProcessor,
): Promise<number> {
  try {
    // Fetch failures are source failures by construction and bisect below;
    // anything the processor throws is a database failure and propagates.
    const fetched = await fetchWindow(chain, client, bounds);
    await processWindow(chain, deps, bounds, fetched);
    return fetched.txs.length;
  } catch (error) {
    if (!isSourceFailure(error)) throw error;

    const span = bounds.maxHeight - bounds.minHeight;
    const reason = error instanceof Error ? error.message : String(error);

    if (span <= MIN_ISOLATION) {
      await recordGap(deps.pool, chain.id, bounds.minHeight, bounds.maxHeight, reason);
      logger.error('range unreadable, recorded as gap', {
        chain: chain.id,
        from: bounds.minHeight,
        to: bounds.maxHeight,
        reason,
      });
      return 0;
    }

    const mid = bounds.minHeight + Math.floor(span / 2);
    logger.warn('range failed, bisecting to isolate', {
      chain: chain.id,
      from: bounds.minHeight,
      to: bounds.maxHeight,
      reason,
    });

    const lower = await ingestRange(chain, client, deps, { minHeight: bounds.minHeight, maxHeight: mid }, processWindow);
    const upper = await ingestRange(chain, client, deps, { minHeight: mid, maxHeight: bounds.maxHeight }, processWindow);
    return lower + upper;
  }
}

/** True for failures originating at the RPC source rather than in our database. */
function isSourceFailure(error: unknown): boolean {
  return error instanceof RpcError || error instanceof CircuitOpenError;
}

/**
 * Fetches one height window: every IBC transaction in it, plus the block time
 * of every height they landed in.
 *
 * Times are resolved for all fetched transactions rather than only those that
 * produce rows, because the archive records a time per transaction and
 * derivation runs with no network to look one up later.
 */
async function fetchWindow(
  chain: ChainConfig,
  client: RpcClient,
  bounds: HeightWindow,
): Promise<FetchedWindow> {
  // A single transaction can match several action queries -- a relay bundling
  // a receive and an acknowledgement matches both -- so results are keyed by
  // hash before anything else sees them.
  const byHash = new Map<string, RpcTx>();
  for (const action of Object.values(IBC_ACTIONS)) {
    for (const tx of await txSearchAll(client, action, bounds)) {
      byHash.set(tx.hash, tx);
    }
  }

  const txs = [...byHash.values()];
  const times =
    txs.length > 0
      ? await fetchBlockTimes(client, txs.map((tx) => Number(tx.height)))
      : new Map<number, Date>();

  logger.debug('window fetched', { chain: chain.id, txs: txs.length, ...bounds });
  return { txs, times };
}

/**
 * Decodes and commits one fetched window into legs, sends, and fees.
 *
 * Everything lands in a single transaction with the cursor advance, so a
 * failure anywhere leaves the window undone rather than half-written.
 */
export const processLegWindow: WindowProcessor = async function processLegWindow(
  chain: ChainConfig,
  deps: BackfillDeps,
  bounds: HeightWindow,
  fetched: FetchedWindow,
): Promise<void> {
  const decoded = fetched.txs.map((tx) => decodeTx(chain.id, tx));
  const rawLegs = decoded.flatMap((d) => d.legs);
  const rawSends = decoded.flatMap((d) => d.sends);
  const rawFees = decoded.flatMap((d) => (d.fee ? [d.fee] : []));

  const { times } = fetched;
  const legs = attachTimes(rawLegs, times);
  const sends = attachTimes(rawSends, times);
  const fees = attachTimes(rawFees, times);

  const dropped = rawLegs.length + rawSends.length - (legs.length + sends.length);
  if (dropped > 0) {
    logger.warn('rows dropped for missing block time', { chain: chain.id, dropped, ...bounds });
  }

  // The cursor advances even for a window with no IBC activity. Long quiet
  // stretches are common, and skipping the commit for them would make a crash
  // resume from the last *productive* window instead of the last examined one
  // -- potentially millions of heights of rework.
  await withTransaction(deps.pool, async (dbClient) => {
    if (sends.length > 0) await insertSends(dbClient, sends);
    if (legs.length > 0) {
      const inserted = await insertLegs(dbClient, legs);
      await bumpRollups(dbClient, inserted);
    }
    if (fees.length > 0) {
      // Only newly inserted rows bump the rollup, so replaying a window does
      // not inflate reported spend.
      await bumpFeeRollups(dbClient, await insertFees(dbClient, fees));
    }
    if (legs.length > 0 || sends.length > 0) {
      const keys: PacketKey[] = [...legs, ...sends];
      await deriveTransfersForKeys(dbClient, keys);
    }
    // Committed with the rows so the cursor can never be ahead of the data it
    // claims to cover. Hardcoded because this processor is the backfill phase.
    await writeCursor(dbClient, chain.id, 'backfill', bounds.maxHeight);
  });
};

/**
 * Sizes the next window from the last one's yield.
 *
 * Sparse regions are crossed in large strides; dense ones are narrowed so a
 * window's result set never grows deep enough for tx_search pagination to
 * become the bottleneck.
 */
export function nextWindow(current: number, found: number): number {
  if (found > NARROW_ABOVE) return Math.max(MIN_WINDOW, Math.floor(current / 2));
  if (found < WIDEN_BELOW) return Math.min(MAX_WINDOW, current * 2);
  return current;
}
