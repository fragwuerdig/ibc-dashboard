import type { ChainConfig } from '../config/chains.js';
import { decodeTx, type PacketKey } from '../decode/events.js';
import { readCursor, writeCursor, writeProgress } from '../db/cursors.js';
import { recordProgressSample } from '../db/progress.js';
import { insertFees } from '../db/fees.js';
import { listOpenGaps, type IngestGap } from '../db/gaps.js';
import { attachTimes, insertLegs, insertSends } from '../db/legs.js';
import { withTransaction, type DbPool } from '../db/pool.js';
import { bumpFeeRollups, bumpRollups } from '../db/rollups.js';
import { deriveTransfersForKeys, deriveUnresolvedTransfers, rebuildChannelPeers } from '../db/transfers.js';
import { insertTransferFees } from '../db/transferFees.js';
import { logger } from '../log.js';
import { listSegments, readSegment } from '../archive/reader.js';
import type { HeightRange } from '../archive/paths.js';
import type { PipelineDeps } from './pipeline.js';

/**
 * Rebuilds everything Postgres serves from the archive.
 *
 * No network access at all. Every table this writes is a cache of what the
 * archive already holds, which is what makes a future feature a local
 * re-derive rather than a re-crawl of history the nodes have pruned.
 *
 * It follows the capture cursor rather than the chain head. Deriving a range
 * whose segment does not exist yet would produce an empty range and advance
 * past it, losing that history from the cache with no error anywhere.
 */

/**
 * How often the channel topology is relearned.
 *
 * Relearning scans both raw tables and re-derives every transfer still missing
 * a destination chain -- a set that only grows, because a packet whose
 * counterparty chain is outside the indexed set never resolves. Doing it per
 * segment makes derivation slower every day it runs, which is the decay this
 * bound exists to prevent. Topology itself is a few dozen rows that change
 * about never, so a coarse cadence loses nothing.
 *
 * Both bounds apply: whichever comes first. The count keeps a long catch-up
 * from going far without refreshing; the interval keeps a short run, or a
 * steady state deriving one segment at a time, from refreshing constantly.
 */
const PEERS_REFRESH_SEGMENTS = 100;
const PEERS_REFRESH_INTERVAL_MS = 5 * 60_000;

interface RefreshState {
  segmentsSince: number;
  lastRefreshAt: number;
}

/** Per chain, held in memory: losing it on restart costs one extra refresh. */
const refreshState = new Map<string, RefreshState>();

/**
 * Serializes topology refreshes across chains.
 *
 * `runDerive` follows every chain concurrently, but `refreshTopology` rebuilds
 * `channel_peers` and re-derives `transfers` for the whole dataset, not just
 * the chain that triggered it. Two chains hitting their refresh cadence
 * together used to run that rebuild in overlapping transactions, which
 * Postgres reported as "deadlock detected" and aborted -- observed across
 * several chains during a rederive, when catch-up makes refreshes frequent.
 * Chaining onto this promise makes the second refresh wait for the first
 * instead of racing it.
 */
let topologyRefreshChain: Promise<void> = Promise.resolve();

export function shouldRefreshTopology(state: RefreshState, now: number): boolean {
  if (state.segmentsSince === 0) return false;
  if (state.segmentsSince >= PEERS_REFRESH_SEGMENTS) return true;
  return now - state.lastRefreshAt >= PEERS_REFRESH_INTERVAL_MS;
}

const RESTART_BASE_MS = 15_000;
const RESTART_MAX_MS = 5 * 60_000;
const POLL_MS = 5_000;

const defaultSleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

export async function runDerive(deps: PipelineDeps): Promise<void> {
  logger.info('derive starting', { chains: deps.chains.map((c) => c.id) });
  await Promise.all(deps.chains.map((chain) => superviseChain(chain, deps)));
  logger.info('derive stopped');
}

async function superviseChain(chain: ChainConfig, deps: PipelineDeps): Promise<void> {
  const sleep = deps.sleepImpl ?? defaultSleep;
  let failures = 0;

  for (let attempt = 0; deps.maxAttempts === undefined || attempt < deps.maxAttempts; attempt++) {
    if (deps.signal?.aborted) return;

    try {
      await followChain(chain, deps);
      if (deps.signal?.aborted) return;
      failures = 0;
    } catch (error) {
      failures += 1;
      logger.error('derive failed, will retry', {
        chain: chain.id,
        failures,
        error: error instanceof Error ? error.message : String(error),
      });
    }

    if (deps.signal?.aborted) return;
    await sleep(Math.min(RESTART_MAX_MS, RESTART_BASE_MS * 2 ** Math.max(0, failures - 1)));
  }
}

/** Derives everything available, then keeps pace with capture. */
async function followChain(chain: ChainConfig, deps: PipelineDeps): Promise<void> {
  const sleep = deps.sleepImpl ?? defaultSleep;

  for (let poll = 0; deps.maxTailPolls === undefined || poll <= deps.maxTailPolls; poll++) {
    if (deps.signal?.aborted) return;
    const advanced = await deriveAvailable(chain, deps);
    if (deps.signal?.aborted) return;
    if (deps.maxTailPolls !== undefined && poll >= deps.maxTailPolls) return;
    if (!advanced) await sleep(POLL_MS);
  }
}

/**
 * Derives every segment the archive holds up to the capture cursor.
 *
 * Returns whether anything was derived, so the caller can back off when it has
 * caught up rather than spinning on an unchanged archive.
 */
export async function deriveAvailable(chain: ChainConfig, deps: PipelineDeps): Promise<boolean> {
  const captured = await readCursor(deps.pool, chain.id, 'capture');
  if (captured === null) return false;

  const segments = await listSegments(deps.config.archiveDir, chain.id);
  if (segments.length === 0) return false;

  let cursor = (await readCursor(deps.pool, chain.id, 'derive')) ?? segments[0]!.minHeight;
  await writeProgress(deps.pool, chain.id, 'derive', segments[0]!.minHeight, captured);

  const gaps = await listOpenGaps(deps.pool, chain.id);
  const state = refreshState.get(chain.id) ?? { segmentsSince: 0, lastRefreshAt: 0 };
  refreshState.set(chain.id, state);
  let derived = 0;

  for (const segment of segments) {
    if (deps.signal?.aborted) break;
    if (segment.maxHeight <= cursor) continue;
    if (segment.maxHeight > captured) break;

    // A hole between the cursor and this segment is either a range capture
    // recorded as unreadable, which will never arrive, or one it has not
    // reached yet. Only the first is safe to step over.
    if (segment.minHeight > cursor && !isRecordedGap(gaps, cursor, segment.minHeight)) {
      logger.debug('waiting for capture to fill a hole', {
        chain: chain.id,
        from: cursor,
        to: segment.minHeight,
      });
      break;
    }

    await deriveSegment(chain, deps, segment);
    cursor = segment.maxHeight;
    derived += 1;
    await recordProgressSample(deps.pool, chain.id, 'derive', cursor, captured);

    state.segmentsSince += 1;
    if (shouldRefreshTopology(state, deps.now?.() ?? Date.now())) {
      await refreshTopology(deps.pool);
      state.segmentsSince = 0;
      state.lastRefreshAt = deps.now?.() ?? Date.now();
    }
  }

  if (derived > 0) {
    logger.info('derived segments', { chain: chain.id, segments: derived, through: cursor });
  }

  return derived > 0;
}

async function deriveSegment(
  chain: ChainConfig,
  deps: PipelineDeps,
  range: HeightRange,
): Promise<void> {
  const times = new Map<number, Date>();
  const decoded = [];

  for await (const record of readSegment(deps.config.archiveDir, chain.id, range)) {
    times.set(Number(record.tx.height), new Date(record.time));
    decoded.push(decodeTx(chain.id, record.tx));
  }

  const legs = attachTimes(decoded.flatMap((d) => d.legs), times);
  const sends = attachTimes(decoded.flatMap((d) => d.sends), times);
  const fees = attachTimes(decoded.flatMap((d) => (d.fee ? [d.fee] : [])), times);
  const senderFees = attachTimes(
    decoded.flatMap((d) => (d.senderFee ? [d.senderFee] : [])),
    times,
  );

  // The cursor commits with the rows, so a crash re-derives the segment rather
  // than skipping it. Re-deriving is free: every insert conflicts and only
  // genuinely new rows bump a rollup.
  await withTransaction(deps.pool, async (dbClient) => {
    if (sends.length > 0) await insertSends(dbClient, sends);
    if (legs.length > 0) {
      await bumpRollups(dbClient, await insertLegs(dbClient, legs));
    }
    if (fees.length > 0) {
      await bumpFeeRollups(dbClient, await insertFees(dbClient, fees));
    }
    // No rollup: sender fees are never aggregated, which is what keeps them out
    // of every figure that reports relaying cost.
    if (senderFees.length > 0) await insertTransferFees(dbClient, senderFees);
    if (legs.length > 0 || sends.length > 0) {
      const keys: PacketKey[] = [...legs, ...sends];
      await deriveTransfersForKeys(dbClient, keys);
    }
    await writeCursor(dbClient, chain.id, 'derive', range.maxHeight);
  });
}

async function refreshTopology(pool: DbPool): Promise<void> {
  const run = () =>
    withTransaction(pool, async (dbClient) => {
      await rebuildChannelPeers(dbClient);
      await deriveUnresolvedTransfers(dbClient);
    });
  // Chained rather than awaited-then-run: queuing behind whatever is already
  // pending is what keeps two chains' refreshes from ever overlapping, even
  // when both arrive while a third is still running.
  const next = topologyRefreshChain.then(run, run);
  topologyRefreshChain = next.then(
    () => undefined,
    () => undefined,
  );
  await next;
}

function isRecordedGap(gaps: readonly IngestGap[], from: number, to: number): boolean {
  return gaps.some(
    (gap) => Number(gap.from_height) <= from && Number(gap.to_height) >= to,
  );
}
