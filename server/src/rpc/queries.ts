import type { RpcClient } from './client.js';
import {
  blockchainSchema,
  statusSchema,
  txSearchSchema,
  type RpcTx,
  type StatusResult,
} from './schemas.js';

/**
 * IBC message types the indexer enumerates.
 *
 * Client updates produce no legs, but relayers pay to submit them continuously
 * whether or not there is a packet to deliver, and an update-only transaction
 * is invisible to the other four queries. Sampling a 2000-block Osmosis window
 * found 18 of 236 relayer transactions were update-only, so omitting the
 * action undercounts relaying cost by roughly that share.
 */
export const IBC_ACTIONS = {
  send: '/ibc.applications.transfer.v1.MsgTransfer',
  receive: '/ibc.core.channel.v1.MsgRecvPacket',
  acknowledge: '/ibc.core.channel.v1.MsgAcknowledgement',
  timeout: '/ibc.core.channel.v1.MsgTimeout',
  updateClient: '/ibc.core.client.v1.MsgUpdateClient',
} as const;

export type IbcAction = keyof typeof IBC_ACTIONS;

/** CometBFT caps tx_search page size at 100. */
export const MAX_PER_PAGE = 100;

/** /blockchain returns at most 20 block metas per call. */
export const MAX_HEADER_SPAN = 20;

export async function fetchStatus(client: RpcClient): Promise<StatusResult> {
  return client.call('/status', {}, statusSchema);
}

export interface Coverage {
  /** Earliest height every backend behind this endpoint can serve. */
  floor: number;
  /** Latest height every backend can serve. */
  head: number;
  /** True when the endpoint answered with differing retention windows. */
  loadBalanced: boolean;
}

/**
 * Determines the height range an endpoint can serve *reliably*.
 *
 * Some endpoints sit behind a load balancer fronting nodes with different
 * retention -- tc-rpc answers as either `pumpfun` (2025-04) or `puya`
 * (2026-05). This matters more than it looks: tx_search for a height the
 * answering node has pruned returns zero results rather than an error, so
 * enumerating a range only one backend holds would silently record gaps that
 * are indistinguishable from genuine quiet periods.
 *
 * Taking the intersection across several probes means every window can be
 * served by whichever backend happens to answer. It trades reachable depth
 * for the guarantee that what is indexed is actually complete.
 */
export async function probeCoverage(client: RpcClient, samples = 5): Promise<Coverage> {
  const floors: number[] = [];
  const heads: number[] = [];

  for (let i = 0; i < samples; i++) {
    const status = await fetchStatus(client);
    floors.push(Number(status.sync_info.earliest_block_height));
    heads.push(Number(status.sync_info.latest_block_height));
  }

  return {
    floor: Math.max(...floors),
    head: Math.min(...heads),
    loadBalanced: new Set(floors).size > 1,
  };
}

export interface HeightWindow {
  /** Inclusive. */
  minHeight: number;
  /** Exclusive. */
  maxHeight: number;
}

/**
 * Builds the tx_search query for one action within one height window.
 *
 * The height bounds are what make this usable at all: an unbounded
 * `message.action` search on a high-volume chain does not return, while the
 * same query constrained to a 10k-height window answers in about a second.
 */
export function buildTxSearchQuery(action: string, window: HeightWindow): string {
  return `"message.action='${action}' AND tx.height >= ${window.minHeight} AND tx.height < ${window.maxHeight}"`;
}

export interface TxSearchPage {
  txs: RpcTx[];
  totalCount: number;
}

export async function txSearchPage(
  client: RpcClient,
  action: string,
  window: HeightWindow,
  page: number,
  perPage: number = MAX_PER_PAGE,
): Promise<TxSearchPage> {
  const result = await client.call(
    '/tx_search',
    {
      query: buildTxSearchQuery(action, window),
      per_page: String(Math.min(perPage, MAX_PER_PAGE)),
      page: String(page),
      order_by: '"asc"',
    },
    txSearchSchema,
  );
  return { txs: result.txs, totalCount: Number(result.total_count) };
}

/**
 * Pages through every transaction matching one action in one window.
 *
 * The first page reports the total, so every remaining page is known up front
 * and fetched together. The client's semaphore bounds how many actually run at
 * once; issuing them one at a time instead left that limit unused and made a
 * window cost one full round trip per page.
 */
export async function txSearchAll(
  client: RpcClient,
  action: string,
  window: HeightWindow,
): Promise<RpcTx[]> {
  const first = await txSearchPage(client, action, window, 1);
  const pages = Math.ceil(first.totalCount / MAX_PER_PAGE);
  if (pages <= 1) return first.txs;

  const rest = await Promise.all(
    Array.from({ length: pages - 1 }, (_, i) => txSearchPage(client, action, window, i + 2)),
  );

  // Assembled by page index rather than completion order, so results stay in
  // the order the node reported them.
  return [first, ...rest].flatMap((page) => page.txs);
}

/** Groups sorted heights into the fewest 20-block spans that cover them. */
export function blockTimeSpans(heights: readonly number[]): HeightWindow[] {
  const sorted = [...new Set(heights)].sort((a, b) => a - b);
  const spans: HeightWindow[] = [];

  let index = 0;
  while (index < sorted.length) {
    const start = sorted[index]!;
    // Take every height that fits within one 20-block span.
    let end = start;
    let count = 1;
    while (index + count < sorted.length && sorted[index + count]! - start < MAX_HEADER_SPAN) {
      end = sorted[index + count]!;
      count += 1;
    }
    spans.push({ minHeight: start, maxHeight: end });
    index += count;
  }

  return spans;
}

/**
 * Resolves block timestamps for the given heights.
 *
 * tx_search results carry height but no time, and fetching a block per
 * transaction would dominate backfill. /blockchain returns 20 headers per
 * call, so needed heights are requested in spans.
 *
 * Spans are fetched together rather than one after another. This is the
 * dominant cost of a window on a busy chain: a 5000-block Osmosis window
 * touches some seven hundred distinct heights, which scatter into hundreds of
 * spans, and serialising them spent hundreds of round trips per window while
 * the client's concurrency limit sat idle.
 */
export async function fetchBlockTimes(
  client: RpcClient,
  heights: readonly number[],
): Promise<Map<number, Date>> {
  const times = new Map<number, Date>();
  if (heights.length === 0) return times;

  const results = await Promise.all(
    blockTimeSpans(heights).map((span) =>
      client.call(
        '/blockchain',
        { minHeight: String(span.minHeight), maxHeight: String(span.maxHeight) },
        blockchainSchema,
      ),
    ),
  );

  for (const result of results) {
    for (const meta of result.block_metas) {
      times.set(Number(meta.header.height), new Date(meta.header.time));
    }
  }

  return times;
}
