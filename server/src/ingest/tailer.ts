import type { ChainConfig } from '../config/chains.js';
import { readCursor } from '../db/cursors.js';
import { logger } from '../log.js';
import { RpcClient } from '../rpc/client.js';
import { backfillChain, type BackfillDeps } from './orchestrator.js';

/**
 * Follows each chain's head once backfill has caught up.
 *
 * Tailing is the same walk as backfill: read the cursor, advance to head,
 * commit. Expressing it that way rather than as a separate ingestion path
 * means new blocks go through exactly the decode and correlation code the
 * backfill was verified against, and a gap opened by downtime closes on its
 * own -- a cursor far behind head simply takes more windows to catch up.
 */

const MIN_POLL_MS = 5_000;
const MAX_POLL_MS = 60_000;
/** Backoff applied after a chain errors, so a down node is not hammered. */
const ERROR_POLL_MS = 60_000;

export interface TailDeps extends BackfillDeps {
  /** Stops after this many polls per chain. Tests only. */
  maxPolls?: number;
  sleepImpl?: (ms: number) => Promise<void>;
}

const defaultSleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

export function pollIntervalMs(chain: ChainConfig): number {
  return Math.min(MAX_POLL_MS, Math.max(MIN_POLL_MS, chain.blockTimeSeconds * 2000));
}

export async function runTailers(deps: TailDeps): Promise<void> {
  logger.info('tailing started', { chains: deps.chains.map((c) => c.id) });
  await Promise.all(deps.chains.map((chain) => tailChain(chain, deps)));
  logger.info('tailing stopped');
}

async function tailChain(chain: ChainConfig, deps: TailDeps): Promise<void> {
  const client = (deps.makeClient ?? defaultClient(deps))(chain);
  const sleep = deps.sleepImpl ?? defaultSleep;
  const interval = pollIntervalMs(chain);

  for (let poll = 0; deps.maxPolls === undefined || poll < deps.maxPolls; poll++) {
    if (deps.signal?.aborted) break;

    let wait = interval;
    try {
      const before = await readCursor(deps.pool, chain.id, 'backfill');
      // One status probe is enough here; the coverage window is already known
      // from backfill and this repeats every few seconds.
      await backfillChain(chain, client, deps, { coverageSamples: 1, quiet: true });
      const after = await readCursor(deps.pool, chain.id, 'backfill');

      if (after !== null && after !== before) {
        logger.info('tail advanced', { chain: chain.id, from: before, to: after });
      }
    } catch (error) {
      // A failing chain backs off without disturbing the others.
      wait = ERROR_POLL_MS;
      logger.warn('tail poll failed', {
        chain: chain.id,
        error: error instanceof Error ? error.message : String(error),
      });
    }

    if (deps.signal?.aborted) break;
    await sleep(wait);
  }
}

function defaultClient(deps: TailDeps) {
  return (chain: ChainConfig): RpcClient =>
    new RpcClient({
      chainId: chain.id,
      baseUrl: chain.rpcUrl,
      concurrency: deps.config.rpcConcurrency,
      maxRetries: deps.config.rpcMaxRetries,
    });
}
