import type { ChainConfig } from '../config/chains.js';
import { logger } from '../log.js';
import { RpcClient } from '../rpc/client.js';
import { walkChain, processLegWindow, type BackfillDeps, type WindowProcessor } from './orchestrator.js';
import { readCursor, type CursorPhase } from '../db/cursors.js';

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

/**
 * One pass over every chain's history, then over its head.
 *
 * Capture and derivation are the same shape -- walk to head, then follow it --
 * differing only in what a window does. Naming that shape keeps supervision,
 * backoff, and tailing in one place rather than once per job.
 */
export interface IngestJob {
  name: string;
  phase: CursorPhase;
  processWindow: WindowProcessor;
  /** Runs once before any chain starts. Fails the job rather than a window. */
  preflight?: (deps: PipelineDeps) => Promise<void>;
}

export const LEG_JOB: IngestJob = {
  name: 'ingestion',
  phase: 'backfill',
  processWindow: processLegWindow,
};

export async function runIngestion(deps: PipelineDeps): Promise<void> {
  await runJob(LEG_JOB, deps);
}

export async function runJob(job: IngestJob, deps: PipelineDeps): Promise<void> {
  if (job.preflight) await job.preflight(deps);

  logger.info('job starting', { job: job.name, chains: deps.chains.map((c) => c.id) });
  await Promise.all(deps.chains.map((chain) => superviseChain(job, chain, deps)));
  logger.info('job stopped', { job: job.name });
}

async function superviseChain(job: IngestJob, chain: ChainConfig, deps: PipelineDeps): Promise<void> {
  const sleep = deps.sleepImpl ?? defaultSleep;
  let failures = 0;

  for (let attempt = 0; deps.maxAttempts === undefined || attempt < deps.maxAttempts; attempt++) {
    if (deps.signal?.aborted) return;

    try {
      await runChain(job, chain, deps);
      if (deps.signal?.aborted) return;
      // A clean return means tailing ended without the shutdown signal, which
      // should not happen; restart rather than leave the chain unfollowed.
      failures = 0;
      logger.warn('chain pipeline ended unexpectedly, restarting', { job: job.name, chain: chain.id });
    } catch (error) {
      failures += 1;
      logger.error('chain pipeline failed, will retry', {
        job: job.name,
        chain: chain.id,
        failures,
        error: error instanceof Error ? error.message : String(error),
      });
    }

    if (deps.signal?.aborted) return;
    await sleep(restartDelayMs(failures));
  }
}

/** Walk to head, then follow it. Both are the same walk. */
async function runChain(job: IngestJob, chain: ChainConfig, deps: PipelineDeps): Promise<void> {
  const client = (deps.makeClient ?? defaultClient(deps))(chain);
  const walk = { phase: job.phase, processWindow: job.processWindow };

  const outcome = await walkChain(chain, client, deps, walk);
  if (outcome.status !== 'complete') return;

  const interval = pollIntervalMs(chain);
  const sleep = deps.sleepImpl ?? defaultSleep;
  logger.info('tailing chain', { job: job.name, chain: chain.id, intervalMs: interval });

  for (let poll = 0; deps.maxTailPolls === undefined || poll < deps.maxTailPolls; poll++) {
    if (deps.signal?.aborted) return;
    await sleep(interval);
    if (deps.signal?.aborted) return;

    const before = await readCursor(deps.pool, chain.id, job.phase);
    await walkChain(chain, client, deps, { ...walk, coverageSamples: 1, quiet: true });
    const after = await readCursor(deps.pool, chain.id, job.phase);

    if (after !== null && after !== before) {
      logger.info('tail advanced', { job: job.name, chain: chain.id, from: before, to: after });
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
