import type { ChainConfig } from '../config/chains.js';
import { logger } from '../log.js';
import { RpcClient } from '../rpc/client.js';
import { backfillChain, type BackfillDeps } from './orchestrator.js';
import { readCursor } from '../db/cursors.js';

/**
 * Per-chain ingestion, supervised.
 *
 * Each chain runs its own backfill-then-tail pipeline. Sequencing this
 * globally was wrong in two ways: a chain that finished backfill sat idle
 * waiting for the slowest one before it began following head, and a chain
 * whose backfill failed was abandoned for the lifetime of the process. One
 * unreadable range on one chain could therefore stop every chain from ever
 * becoming current.
 *
 * Here a failure restarts that chain alone, after a backoff, indefinitely.
 * Progress is durable in the cursor, so a restart resumes rather than redoes.
 */

const RESTART_BASE_MS = 15_000;
const RESTART_MAX_MS = 5 * 60_000;

const MIN_POLL_MS = 5_000;
const MAX_POLL_MS = 60_000;

/** Poll roughly every couple of blocks, bounded at both ends. Block times
 *  differ by an order of magnitude across these chains. */
export function pollIntervalMs(chain: ChainConfig): number {
  return Math.min(MAX_POLL_MS, Math.max(MIN_POLL_MS, chain.blockTimeSeconds * 2000));
}

export interface PipelineDeps extends BackfillDeps {
  /** Stops each chain after this many supervised attempts. Tests only. */
  maxAttempts?: number;
  /** Bounds the tail loop. Tests only; in production it runs until shutdown. */
  maxTailPolls?: number;
  sleepImpl?: (ms: number) => Promise<void>;
}

const defaultSleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

export function restartDelayMs(consecutiveFailures: number): number {
  return Math.min(RESTART_MAX_MS, RESTART_BASE_MS * 2 ** Math.max(0, consecutiveFailures - 1));
}

export async function runIngestion(deps: PipelineDeps): Promise<void> {
  logger.info('ingestion starting', { chains: deps.chains.map((c) => c.id) });
  await Promise.all(deps.chains.map((chain) => superviseChain(chain, deps)));
  logger.info('ingestion stopped');
}

async function superviseChain(chain: ChainConfig, deps: PipelineDeps): Promise<void> {
  const sleep = deps.sleepImpl ?? defaultSleep;
  let failures = 0;

  for (let attempt = 0; deps.maxAttempts === undefined || attempt < deps.maxAttempts; attempt++) {
    if (deps.signal?.aborted) return;

    try {
      await runChain(chain, deps);
      if (deps.signal?.aborted) return;
      // A clean return means tailing ended without the shutdown signal, which
      // should not happen; restart rather than leave the chain unfollowed.
      failures = 0;
      logger.warn('chain pipeline ended unexpectedly, restarting', { chain: chain.id });
    } catch (error) {
      failures += 1;
      logger.error('chain pipeline failed, will retry', {
        chain: chain.id,
        failures,
        error: error instanceof Error ? error.message : String(error),
      });
    }

    if (deps.signal?.aborted) return;
    await sleep(restartDelayMs(failures));
  }
}

/** Backfill to head, then follow it. Both are the same walk. */
async function runChain(chain: ChainConfig, deps: PipelineDeps): Promise<void> {
  const client = (deps.makeClient ?? defaultClient(deps))(chain);

  const outcome = await backfillChain(chain, client, deps);
  if (outcome.status !== 'complete') return;

  const interval = pollIntervalMs(chain);
  const sleep = deps.sleepImpl ?? defaultSleep;
  logger.info('tailing chain', { chain: chain.id, intervalMs: interval });

  for (let poll = 0; deps.maxTailPolls === undefined || poll < deps.maxTailPolls; poll++) {
    if (deps.signal?.aborted) return;
    await sleep(interval);
    if (deps.signal?.aborted) return;

    const before = await readCursor(deps.pool, chain.id, 'backfill');
    await backfillChain(chain, client, deps, { coverageSamples: 1, quiet: true });
    const after = await readCursor(deps.pool, chain.id, 'backfill');

    if (after !== null && after !== before) {
      logger.info('tail advanced', { chain: chain.id, from: before, to: after });
    }
  }
}

function defaultClient(deps: PipelineDeps) {
  return (chain: ChainConfig): RpcClient =>
    new RpcClient({
      chainId: chain.id,
      baseUrl: chain.rpcUrl,
      concurrency: deps.config.rpcConcurrency,
      maxRetries: deps.config.rpcMaxRetries,
    });
}
