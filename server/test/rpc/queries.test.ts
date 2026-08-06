import { describe, expect, it, vi } from 'vitest';
import { RpcClient } from '../../src/rpc/client.js';
import {
  blockTimeSpans,
  IBC_ACTIONS,
  MAX_HEADER_SPAN,
  buildTxSearchQuery,
  fetchBlockTimes,
  probeCoverage,
  txSearchAll,
} from '../../src/rpc/queries.js';

function jsonResponse(result: unknown): Response {
  return new Response(JSON.stringify({ jsonrpc: '2.0', id: -1, result }), { status: 200 });
}

function client(fetchImpl: typeof fetch): RpcClient {
  return new RpcClient({
    chainId: 'columbus-5',
    baseUrl: 'https://example.test',
    concurrency: 4,
    maxRetries: 0,
    fetchImpl,
    sleepImpl: async () => undefined,
  });
}

describe('buildTxSearchQuery', () => {
  it('constrains the search to a half-open height window', () => {
    const query = buildTxSearchQuery(IBC_ACTIONS.receive, { minHeight: 100, maxHeight: 200 });
    expect(query).toBe(
      `"message.action='/ibc.core.channel.v1.MsgRecvPacket' AND tx.height >= 100 AND tx.height < 200"`,
    );
  });

  it('wraps the whole expression in the quotes the RPC expects', () => {
    const query = buildTxSearchQuery(IBC_ACTIONS.send, { minHeight: 1, maxHeight: 2 });
    expect(query.startsWith('"')).toBe(true);
    expect(query.endsWith('"')).toBe(true);
  });
});

describe('txSearchAll', () => {
  it('pages until every matching transaction is collected', async () => {
    const page = (n: number) => ({
      total_count: '250',
      txs: Array.from({ length: n }, (_, i) => ({
        hash: `H${i}`,
        height: '100',
        tx_result: { code: 0, events: [] },
      })),
    });
    const fetchImpl = vi.fn(async (url: URL) => {
      const p = Number(url.searchParams.get('page'));
      return jsonResponse(p === 3 ? page(50) : page(100));
    });

    const txs = await txSearchAll(client(fetchImpl as unknown as typeof fetch), IBC_ACTIONS.receive, {
      minHeight: 0,
      maxHeight: 10_000,
    });

    expect(txs).toHaveLength(250);
    expect(fetchImpl).toHaveBeenCalledTimes(3);
  });

  it('makes a single request when the window fits one page', async () => {
    const fetchImpl = vi.fn(async () =>
      jsonResponse({ total_count: '2', txs: [
        { hash: 'A', height: '5', tx_result: { code: 0, events: [] } },
        { hash: 'B', height: '6', tx_result: { code: 0, events: [] } },
      ] }),
    );
    const txs = await txSearchAll(client(fetchImpl as unknown as typeof fetch), IBC_ACTIONS.send, {
      minHeight: 0,
      maxHeight: 100,
    });
    expect(txs).toHaveLength(2);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it('returns nothing for an empty window without extra requests', async () => {
    const fetchImpl = vi.fn(async () => jsonResponse({ total_count: '0', txs: [] }));
    const txs = await txSearchAll(client(fetchImpl as unknown as typeof fetch), IBC_ACTIONS.timeout, {
      minHeight: 0,
      maxHeight: 100,
    });
    expect(txs).toHaveLength(0);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });
});

describe('fetchBlockTimes', () => {
  const metas = (from: number, to: number) => ({
    last_height: String(to),
    block_metas: Array.from({ length: to - from + 1 }, (_, i) => ({
      header: { height: String(from + i), time: `2026-08-05T00:00:${String(i).padStart(2, '0')}.000Z` },
    })),
  });

  it('resolves timestamps for the requested heights', async () => {
    const fetchImpl = vi.fn(async () => jsonResponse(metas(100, 104)));
    const times = await fetchBlockTimes(client(fetchImpl as unknown as typeof fetch), [100, 102, 104]);

    expect(times.get(100)?.toISOString()).toBe('2026-08-05T00:00:00.000Z');
    expect(times.get(104)?.toISOString()).toBe('2026-08-05T00:00:04.000Z');
  });

  it('batches heights within one span into a single request', async () => {
    const fetchImpl = vi.fn(async () => jsonResponse(metas(100, 118)));
    await fetchBlockTimes(client(fetchImpl as unknown as typeof fetch), [100, 105, 110, 118]);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it('splits heights spanning more than the header limit into multiple requests', async () => {
    const fetchImpl = vi.fn(async (url: URL) => {
      const min = Number(url.searchParams.get('minHeight'));
      const max = Number(url.searchParams.get('maxHeight'));
      expect(max - min).toBeLessThan(MAX_HEADER_SPAN);
      return jsonResponse(metas(min, max));
    });

    await fetchBlockTimes(client(fetchImpl as unknown as typeof fetch), [100, 150, 200]);
    expect(fetchImpl).toHaveBeenCalledTimes(3);
  });

  it('deduplicates repeated heights', async () => {
    const fetchImpl = vi.fn(async () => jsonResponse(metas(100, 100)));
    const times = await fetchBlockTimes(client(fetchImpl as unknown as typeof fetch), [100, 100, 100]);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(times.size).toBe(1);
  });

  it('makes no request for an empty height list', async () => {
    const fetchImpl = vi.fn(async () => jsonResponse(metas(1, 1)));
    const times = await fetchBlockTimes(client(fetchImpl as unknown as typeof fetch), []);
    expect(times.size).toBe(0);
    expect(fetchImpl).not.toHaveBeenCalled();
  });
});

describe('probeCoverage', () => {
  const status = (earliest: number, latest: number) => ({
    node_info: { network: 'columbus-5' },
    sync_info: {
      earliest_block_height: String(earliest),
      latest_block_height: String(latest),
      earliest_block_time: '2025-04-15T00:00:00Z',
      latest_block_time: '2026-08-05T00:00:00Z',
    },
  });

  it('reports a single node as not load balanced', async () => {
    const fetchImpl = vi.fn(async () => jsonResponse(status(100, 5000)));
    const coverage = await probeCoverage(client(fetchImpl as unknown as typeof fetch), 3);
    expect(coverage).toEqual({ floor: 100, head: 5000, loadBalanced: false });
  });

  it('takes the shallowest floor when backends disagree', async () => {
    // tc-rpc answers as either pumpfun (deep) or puya (shallow). A window the
    // answering node has pruned returns zero results rather than an error, so
    // only the range both can serve is safe to enumerate.
    const responses = [status(22_883_439, 29_817_494), status(28_615_779, 29_817_494), status(22_883_439, 29_817_494)];
    let i = 0;
    const fetchImpl = vi.fn(async () => jsonResponse(responses[i++ % responses.length]));

    const coverage = await probeCoverage(client(fetchImpl as unknown as typeof fetch), 3);
    expect(coverage.floor).toBe(28_615_779);
    expect(coverage.loadBalanced).toBe(true);
  });

  it('takes the lowest head so no window chases a height a backend lacks', async () => {
    const responses = [status(100, 5000), status(100, 4990)];
    let i = 0;
    const fetchImpl = vi.fn(async () => jsonResponse(responses[i++ % responses.length]));

    const coverage = await probeCoverage(client(fetchImpl as unknown as typeof fetch), 2);
    expect(coverage.head).toBe(4990);
  });

  it('probes the requested number of times', async () => {
    const fetchImpl = vi.fn(async () => jsonResponse(status(100, 5000)));
    await probeCoverage(client(fetchImpl as unknown as typeof fetch), 5);
    expect(fetchImpl).toHaveBeenCalledTimes(5);
  });
});

/**
 * Serialising these left the client's concurrency limit unused and made a
 * window cost one round trip per page and per height span -- hundreds of them
 * on a busy chain, which is what dominated catch-up time.
 */
describe('windows are fetched in parallel', () => {
  function countingClient(handler: (url: URL) => unknown, concurrency = 4) {
    let inFlight = 0;
    let peak = 0;
    const client = new RpcClient({
      chainId: 'test',
      baseUrl: 'https://node.test',
      concurrency,
      maxRetries: 0,
      fetchImpl: (async (input: unknown) => {
        inFlight += 1;
        peak = Math.max(peak, inFlight);
        await new Promise((r) => setTimeout(r, 5));
        inFlight -= 1;
        return new Response(
          JSON.stringify({ jsonrpc: '2.0', id: -1, result: handler(new URL(String(input))) }),
          { status: 200 },
        );
      }) as unknown as typeof fetch,
      sleepImpl: async () => undefined,
    });
    return { client, peak: () => peak };
  }

  it('fetches later pages of one action together', async () => {
    const { client, peak } = countingClient((url) => {
      const page = Number(url.searchParams.get('page'));
      return {
        total_count: '450',
        txs: Array.from({ length: page < 5 ? 100 : 50 }, (_, i) => ({
          hash: `P${page}-${i}`,
          height: '100',
          tx_result: { code: 0, events: [] },
        })),
      };
    });

    const txs = await txSearchAll(client, 'action', { minHeight: 0, maxHeight: 10 });
    expect(txs).toHaveLength(450);
    expect(peak()).toBeGreaterThan(1);
  });

  it('keeps pages in the order the node reported them', async () => {
    const { client } = countingClient((url) => {
      const page = Number(url.searchParams.get('page'));
      return {
        total_count: '300',
        txs: [{ hash: `page-${page}`, height: '100', tx_result: { code: 0, events: [] } }],
      };
    });

    const txs = await txSearchAll(client, 'action', { minHeight: 0, maxHeight: 10 });
    expect(txs.map((t) => t.hash)).toEqual(['page-1', 'page-2', 'page-3']);
  });

  it('fetches height spans together', async () => {
    const { client, peak } = countingClient((url) => {
      const min = Number(url.searchParams.get('minHeight'));
      const max = Number(url.searchParams.get('maxHeight'));
      return {
        last_height: String(max),
        block_metas: Array.from({ length: max - min + 1 }, (_, i) => ({
          header: { height: String(min + i), time: '2026-07-01T12:00:00Z' },
        })),
      };
    });

    // Scattered heights, as a busy chain produces: many spans, few heights each.
    const heights = Array.from({ length: 40 }, (_, i) => 1000 + i * 50);
    const times = await fetchBlockTimes(client, heights);

    expect(times.size).toBeGreaterThanOrEqual(40);
    for (const h of heights) expect(times.get(h)).toBeInstanceOf(Date);
    expect(peak()).toBeGreaterThan(1);
  });

  it('never exceeds the configured concurrency', async () => {
    const { client, peak } = countingClient(
      (url) => ({
        last_height: url.searchParams.get('maxHeight'),
        block_metas: [{ header: { height: url.searchParams.get('minHeight'), time: '2026-07-01T12:00:00Z' } }],
      }),
      2,
    );

    await fetchBlockTimes(client, Array.from({ length: 30 }, (_, i) => 1000 + i * 50));
    expect(peak()).toBeLessThanOrEqual(2);
  });
});

describe('blockTimeSpans', () => {
  it('covers every height', () => {
    const heights = [100, 105, 130, 900];
    const spans = blockTimeSpans(heights);
    for (const h of heights) {
      expect(spans.some((span) => h >= span.minHeight && h <= span.maxHeight)).toBe(true);
    }
  });

  it('packs heights within one span rather than one call each', () => {
    expect(blockTimeSpans([100, 101, 102, 103])).toEqual([{ minHeight: 100, maxHeight: 103 }]);
  });

  it('splits once a height falls outside the span width', () => {
    expect(blockTimeSpans([100, 130])).toHaveLength(2);
  });

  it('deduplicates repeated heights', () => {
    expect(blockTimeSpans([100, 100, 100])).toEqual([{ minHeight: 100, maxHeight: 100 }]);
  });

  it('returns nothing for no heights', () => {
    expect(blockTimeSpans([])).toEqual([]);
  });
});
