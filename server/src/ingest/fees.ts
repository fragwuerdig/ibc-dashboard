import type { ChainConfig } from '../config/chains.js';
import { decodeTx } from '../decode/events.js';
import { writeCursor } from '../db/cursors.js';
import { insertFees } from '../db/fees.js';
import { attachTimes } from '../db/legs.js';
import { withTransaction } from '../db/pool.js';
import { bumpFeeRollups } from '../db/rollups.js';
import { logger } from '../log.js';
import { RpcClient } from '../rpc/client.js';
import { IBC_ACTIONS, fetchBlockTimes, txSearchAll } from '../rpc/queries.js';
import type { RpcTx } from '../rpc/schemas.js';
import { walkChain, type BackfillDeps, type ChainOutcome, type WindowProcessor } from './orchestrator.js';

/**
 * Recovery of fees for history that was indexed before fees were captured.
 *
 * This walks the same windows the leg phase already walked and re-downloads
 * the same payloads, which is the honest cost of having discarded the fee the
 * first time. Fetching each known transaction by hash instead would be the
 * same bytes over roughly two million round trips rather than twenty thousand,
 * so windowed replay wins by three orders of magnitude in requests.
 *
 * It writes nothing but fees: no legs, no sends, no correlation. Under its own
 * cursor phase it can be paused and resumed without disturbing leg ingestion.
 */
export const processFeeWindow: WindowProcessor = async function processFeeWindow(
  chain,
  client,
  deps,
  bounds,
) {
  const byHash = new Map<string, RpcTx>();
  for (const action of Object.values(IBC_ACTIONS)) {
    for (const tx of await txSearchAll(client, action, bounds)) {
      byHash.set(tx.hash, tx);
    }
  }

  const rawFees = [...byHash.values()].flatMap((tx) => {
    const fee = decodeTx(chain.id, tx).fee;
    return fee ? [fee] : [];
  });

  if (rawFees.length === 0) {
    await withTransaction(deps.pool, (dbClient) =>
      writeCursor(dbClient, chain.id, 'fees', bounds.maxHeight),
    );
    return byHash.size;
  }

  const times = await fetchBlockTimes(client, rawFees.map((fee) => fee.height));
  const fees = attachTimes(rawFees, times);

  const dropped = rawFees.length - fees.length;
  if (dropped > 0) {
    logger.warn('fees dropped for missing block time', { chain: chain.id, dropped, ...bounds });
  }

  await withTransaction(deps.pool, async (dbClient) => {
    if (fees.length > 0) {
      await bumpFeeRollups(dbClient, await insertFees(dbClient, fees));
    }
    await writeCursor(dbClient, chain.id, 'fees', bounds.maxHeight);
  });

  return byHash.size;
};

/**
 * Recovers fees across every chain's reachable history, then stops.
 *
 * Unlike the leg pipeline this does not tail: live fee capture already happens
 * in the leg processor, so once this walk reaches head the two meet and there
 * is nothing left for it to do.
 */
export async function runFeeBackfill(deps: BackfillDeps): Promise<ChainOutcome[]> {
  logger.info('fee backfill starting', { chains: deps.chains.map((c) => c.id) });

  const outcomes = await Promise.all(
    deps.chains.map((chain) => backfillFeesForChain(chain, deps)),
  );

  logger.info('fee backfill finished', {
    complete: outcomes.filter((o) => o.status === 'complete').length,
    failed: outcomes.filter((o) => o.status === 'failed').length,
  });
  return outcomes;
}

async function backfillFeesForChain(
  chain: ChainConfig,
  deps: BackfillDeps,
): Promise<ChainOutcome> {
  const client = deps.makeClient?.(chain) ?? defaultFeeClient(chain, deps);
  try {
    return await walkChain(chain, client, deps, {
      phase: 'fees',
      processWindow: processFeeWindow,
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    logger.error('fee backfill failed', { chain: chain.id, error: message });
    return { chainId: chain.id, status: 'failed', lastHeight: 0, error: message };
  }
}

/** Same constructor the leg pipeline uses, so both phases share retry and
 *  circuit-breaker behaviour against the same node. */
function defaultFeeClient(chain: ChainConfig, deps: BackfillDeps): RpcClient {
  return new RpcClient({
    chainId: chain.id,
    baseUrl: chain.rpcUrl,
    concurrency: deps.config.rpcConcurrency,
    maxRetries: deps.config.rpcMaxRetries,
  });
}
