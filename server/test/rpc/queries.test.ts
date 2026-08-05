import { describe, expect, it, vi } from 'vitest';
import { RpcClient } from '../../src/rpc/client.js';
import {
  IBC_ACTIONS,
  MAX_HEADER_SPAN,
  buildTxSearchQuery,
  fetchBlockTimes,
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
