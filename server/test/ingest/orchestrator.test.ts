import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import type { ChainConfig } from '../../src/config/chains.js';
import { loadConfig } from '../../src/config/env.js';
import { readCursor } from '../../src/db/cursors.js';
import { withTransaction, type DbPool } from '../../src/db/pool.js';
import { walkChain, MIN_ISOLATION, nextWindow, type WalkOptions } from '../../src/ingest/orchestrator.js';
import { RpcClient } from '../../src/rpc/client.js';
import { setupDb, truncateAll, TEST_DATABASE_URL } from '../db/helpers.js';

const pool: DbPool = await setupDb();
const config = loadConfig({ DATABASE_URL: TEST_DATABASE_URL, BACKFILL_WINDOW: '1000' });

const chain = (id: string, floor = 100): ChainConfig => ({
  id: id as ChainConfig['id'],
  rpcUrl: 'https://node.test',
  floorHeight: floor,
  backfillPriority: 0,
  blockTimeSeconds: 6,
});

interface NodeState {
  earliest: number;
  latest: number;
  /** height -> txs returned for any action query covering it */
  txsAt?: Record<number, unknown[]>;
  failStatus?: boolean;
}

/** Builds an RpcClient over a stubbed transport that answers like a node. */
function stubClient(id: string, state: NodeState, onCall?: (url: URL) => void): RpcClient {
  const fetchImpl = async (input: unknown): Promise<Response> => {
    const url = new URL(String(input));
    onCall?.(url);

    if (url.pathname === '/status') {
      if (state.failStatus) return new Response('down', { status: 503 });
      return json({
        node_info: { network: id },
        sync_info: {
          earliest_block_height: String(state.earliest),
          latest_block_height: String(state.latest),
          earliest_block_time: '2026-01-01T00:00:00Z',
          latest_block_time: '2026-08-01T00:00:00Z',
        },
      });
    }

    if (url.pathname === '/tx_search') {
      const query = url.searchParams.get('query') ?? '';
      const min = Number(/tx\.height >= (\d+)/.exec(query)?.[1] ?? 0);
      const max = Number(/tx\.height < (\d+)/.exec(query)?.[1] ?? 0);
      const isRecv = query.includes('MsgRecvPacket');
      const txs = isRecv
        ? Object.entries(state.txsAt ?? {})
            .filter(([h]) => Number(h) >= min && Number(h) < max)
            .flatMap(([, v]) => v)
        : [];
      return json({ total_count: String(txs.length), txs });
    }

    if (url.pathname === '/blockchain') {
      const min = Number(url.searchParams.get('minHeight'));
      const max = Number(url.searchParams.get('maxHeight'));
      return json({
        last_height: String(state.latest),
        block_metas: Array.from({ length: max - min + 1 }, (_, i) => ({
          header: { height: String(min + i), time: '2026-07-01T12:00:00Z' },
        })),
      });
    }

    return new Response('not found', { status: 404 });
  };

  return new RpcClient({
    chainId: id,
    baseUrl: 'https://node.test',
    concurrency: 4,
    maxRetries: 0,
    fetchImpl: fetchImpl as unknown as typeof fetch,
    sleepImpl: async () => undefined,
  });
}

function json(result: unknown): Response {
  return new Response(JSON.stringify({ jsonrpc: '2.0', id: -1, result }), { status: 200 });
}

function recvTx(hash: string, height: number, sequence: string) {
  const attrs = (r: Record<string, string>) => Object.entries(r).map(([key, value]) => ({ key, value }));
  return {
    hash,
    height: String(height),
    tx_result: {
      code: 0,
      events: [
        { type: 'message', attributes: attrs({ msg_index: '0', action: '/ibc.core.channel.v1.MsgRecvPacket', sender: 'terra1relayer' }) },
        { type: 'recv_packet', attributes: attrs({ msg_index: '0', packet_sequence: sequence, packet_src_port: 'transfer', packet_src_channel: 'channel-1', packet_dst_port: 'transfer', packet_dst_channel: 'channel-72' }) },
      ],
    },
  };
}

/** The walk under test writes nothing; these suites are about cursor
 *  movement, window sizing, bisection, and gap recording. What a window does
 *  with its transactions is covered by the capture and derive suites. */
const WALK: WalkOptions = { phase: 'capture', processWindow: async () => undefined };

beforeEach(() => truncateAll(pool));
afterAll(() => pool.end());

describe('walkChain', () => {
  it('walks from floor to head and reports completion', async () => {
    const client = stubClient('columbus-5', { earliest: 100, latest: 3000 });
    const outcome = await walkChain(chain('columbus-5'), client, { chains: [], config, pool }, WALK);

    expect(outcome).toMatchObject({ status: 'complete', chainId: 'columbus-5' });
    expect(outcome.lastHeight).toBe(3000);
  });

  it('starts from the node floor when it has pruned past the configured one', async () => {
    const windows: number[] = [];
    const client = stubClient('columbus-5', { earliest: 5000, latest: 5500 }, (url) => {
      if (url.pathname === '/tx_search') {
        windows.push(Number(/>= (\d+)/.exec(url.searchParams.get('query') ?? '')?.[1]));
      }
    });
    await walkChain(chain('columbus-5', 100), client, { chains: [], config, pool }, WALK);

    // Heights the node no longer holds are never enumerated.
    expect(Math.min(...windows)).toBe(5000);
    expect(await readCursor(pool, 'columbus-5', 'capture')).toBe(5500);
  });

  it('commits the cursor across windows containing no IBC activity', async () => {
    // Quiet stretches are progress; not committing them makes a crash redo
    // everything back to the last productive window.
    const client = stubClient('columbus-5', { earliest: 100, latest: 4100 });
    await walkChain(chain('columbus-5'), client, { chains: [], config, pool }, WALK);

    expect(await readCursor(pool, 'columbus-5', 'capture')).toBe(4100);
    const { rows } = await pool.query<{ n: string }>('SELECT COUNT(*) AS n FROM relay_legs');
    expect(rows[0]?.n).toBe('0');
  });

  it('resumes from the committed cursor rather than restarting', async () => {
    const state = { earliest: 100, latest: 2100, txsAt: { 150: [recvTx('AAA', 150, '1')] } };

    // First run stops early via the configured stop height.
    const partial = loadConfig({ DATABASE_URL: TEST_DATABASE_URL, BACKFILL_WINDOW: '1000', BACKFILL_STOP_HEIGHT: '1100' });
    await walkChain(chain('columbus-5'), stubClient('columbus-5', state), { chains: [], config: partial, pool }, WALK);
    expect(await readCursor(pool, 'columbus-5', 'capture')).toBe(1100);

    const froms: number[] = [];
    const client = stubClient('columbus-5', state, (url) => {
      if (url.pathname === '/tx_search') {
        froms.push(Number(/>= (\d+)/.exec(url.searchParams.get('query') ?? '')?.[1]));
      }
    });

    await walkChain(chain('columbus-5'), client, { chains: [], config, pool }, WALK);

    // Nothing below the committed cursor is re-enumerated.
    expect(froms.length).toBeGreaterThan(0);
    expect(Math.min(...froms)).toBeGreaterThanOrEqual(1100);
    expect(await readCursor(pool, 'columbus-5', 'capture')).toBe(2100);
  });

  it('leaves the cursor untouched when a window write fails', async () => {
    const client = stubClient('columbus-5', {
      earliest: 100,
      latest: 1100,
      txsAt: { 150: [recvTx('AAA', 150, '1')] },
    });
    // Spreading a Pool loses its prototype methods, so delegate explicitly.
    const broken = {
      query: pool.query.bind(pool),
      connect: () => Promise.reject(new Error('db down')),
    } as unknown as DbPool;

    // A processor that writes, so the broken pool is actually reached.
    const writing: WalkOptions = {
      phase: 'capture',
      processWindow: (_chain, deps) => withTransaction(deps.pool, async () => undefined),
    };

    await expect(
      walkChain(chain('columbus-5'), client, { chains: [], config, pool: broken }, writing),
    ).rejects.toThrow('db down');

    // The coverage bounds are recorded up front, which seeds the cursor at the
    // floor. What must not happen is advancing past a window that failed.
    expect(await readCursor(pool, 'columbus-5', 'capture')).toBe(100);
  });

  it('stops promptly when the shutdown signal fires', async () => {
    const controller = new AbortController();
    controller.abort();
    const client = stubClient('columbus-5', { earliest: 100, latest: 999_999 });

    const outcome = await walkChain(
      chain('columbus-5'),
      client,
      { chains: [], config, pool, signal: controller.signal },
      WALK,
    );
    expect(outcome.status).toBe('stopped');
  });
});

/**
 * Bisection and gap recording, pinned before the walk was extracted.
 *
 * These are the subtlest paths in the ingester: a range that cannot be read
 * must be narrowed until the unreadable part is isolated, and only that part
 * recorded, so one broken sub-range does not cost the readable remainder.
 */
describe('unreadable ranges', () => {
  /** Fails tx_search for heights inside [from, to), answers normally elsewhere. */
  function brokenRangeClient(id: string, state: NodeState, from: number, to: number): RpcClient {
    const fetchImpl = async (input: unknown): Promise<Response> => {
      const url = new URL(String(input));
      if (url.pathname === '/tx_search') {
        const query = url.searchParams.get('query') ?? '';
        const min = Number(/tx\.height >= (\d+)/.exec(query)?.[1] ?? 0);
        const max = Number(/tx\.height < (\d+)/.exec(query)?.[1] ?? 0);
        if (min < to && max > from) {
          return new Response('nil pointer dereference', { status: 500 });
        }
        return json({ total_count: '0', txs: [] });
      }
      if (url.pathname === '/status') {
        return json({
          node_info: { network: id },
          sync_info: {
            earliest_block_height: String(state.earliest),
            latest_block_height: String(state.latest),
            earliest_block_time: '2026-01-01T00:00:00Z',
            latest_block_time: '2026-08-01T00:00:00Z',
          },
        });
      }
      return new Response('not found', { status: 404 });
    };

    return new RpcClient({
      chainId: id,
      baseUrl: 'https://node.test',
      concurrency: 4,
      maxRetries: 0,
      fetchImpl: fetchImpl as unknown as typeof fetch,
      sleepImpl: async () => undefined,
    });
  }

  async function gaps(chainId: string) {
    const { rows } = await pool.query<{ from_height: string; to_height: string }>(
      'SELECT from_height, to_height FROM ingest_gaps WHERE chain_id = $1 ORDER BY from_height',
      [chainId],
    );
    return rows.map((r) => ({ from: Number(r.from_height), to: Number(r.to_height) }));
  }

  it('isolates an unreadable sub-range instead of failing the whole chain', async () => {
    const client = brokenRangeClient('columbus-5', { earliest: 1000, latest: 2000 }, 1500, 1510);
    const outcome = await walkChain(chain('columbus-5', 1000), client, { chains: [], config, pool }, WALK);

    expect(outcome.status).toBe('complete');
    const recorded = await gaps('columbus-5');
    expect(recorded.length).toBeGreaterThan(0);

    // Only the broken part is given up on, not the whole 1000-height window.
    const spanned = recorded.reduce((sum, gap) => sum + (gap.to - gap.from), 0);
    expect(spanned).toBeLessThanOrEqual(MIN_ISOLATION * 2);
    expect(recorded.every((gap) => gap.from <= 1510 && gap.to >= 1500)).toBe(true);
  });

  it('advances the cursor past an unreadable range rather than stalling on it', async () => {
    const client = brokenRangeClient('osmosis-1', { earliest: 1000, latest: 2000 }, 1500, 1510);
    await walkChain(chain('osmosis-1', 1000), client, { chains: [], config, pool }, WALK);

    expect(await readCursor(pool, 'osmosis-1', 'capture')).toBe(2000);
  });

  it('records no gap when every range reads cleanly', async () => {
    const client = stubClient('noble-1', { earliest: 1000, latest: 1200 });
    await walkChain(chain('noble-1', 1000), client, { chains: [], config, pool }, WALK);

    expect(await gaps('noble-1')).toEqual([]);
  });
});

/**
 * The walk owns the fetch, which is what lets capture be structural rather
 * than something each processor has to remember.
 */
describe('the walk owns the fetch', () => {
  it('hands the processor every transaction in the window, deduplicated', async () => {
    const seen: string[][] = [];
    const client = stubClient('columbus-5', {
      earliest: 100,
      latest: 1100,
      txsAt: { 150: [recvTx('AAA', 150, '1')], 900: [recvTx('BBB', 900, '2')] },
    });

    await walkChain(chain('columbus-5'), client, { chains: [], config, pool }, {
      ...WALK,
      processWindow: async (_chain, _deps, _bounds, fetched) => {
        seen.push(fetched.txs.map((tx) => tx.hash));
      },
    });

    expect(seen.flat().sort()).toEqual(['AAA', 'BBB']);
  });

  it('resolves a block time for every fetched transaction, not only those that produce rows', async () => {
    // The archive records a time per transaction and derivation runs with no
    // network, so a transaction whose time was never looked up is unusable.
    const client = stubClient('columbus-5', {
      earliest: 100,
      latest: 1100,
      txsAt: { 150: [recvTx('AAA', 150, '1')] },
    });

    let times: Map<number, Date> | undefined;
    await walkChain(chain('columbus-5'), client, { chains: [], config, pool }, {
      ...WALK,
      processWindow: async (_chain, _deps, _bounds, fetched) => {
        times = fetched.times;
      },
    });

    expect(times?.get(150)).toBeInstanceOf(Date);
  });

  it('sizes the next window from what the walk fetched, not from what the processor wrote', async () => {
    const client = stubClient('columbus-5', { earliest: 100, latest: 4100 });

    // A processor that writes nothing must still let the walk widen across
    // quiet regions rather than crawling.
    const outcome = await walkChain(chain('columbus-5'), client, { chains: [], config, pool }, {
      ...WALK,
      processWindow: async () => undefined,
    });

    expect(outcome.status).toBe('complete');
    expect(await readCursor(pool, 'columbus-5', 'capture')).toBe(4100);
  });

  it('bisects on a fetch failure and lets a processor failure propagate', async () => {
    const client = stubClient('columbus-5', {
      earliest: 100,
      latest: 1100,
      txsAt: { 150: [recvTx('AAA', 150, '1')] },
    });

    await expect(
      walkChain(chain('columbus-5'), client, { chains: [], config, pool }, {
        ...WALK,
        processWindow: async () => {
          throw new Error('database is down');
        },
      }),
    ).rejects.toThrow('database is down');
  });
});

describe('nextWindow', () => {
  it('widens across sparse regions', () => {
    expect(nextWindow(10_000, 5)).toBe(20_000);
  });

  it('narrows when a window yields enough to make pagination deep', () => {
    expect(nextWindow(10_000, 5_000)).toBe(5_000);
  });

  it('holds steady in the middle band', () => {
    expect(nextWindow(10_000, 1_000)).toBe(10_000);
  });

  it('respects the bounds in both directions', () => {
    expect(nextWindow(400_000, 0)).toBe(400_000);
    expect(nextWindow(500, 999_999)).toBe(500);
  });
});
