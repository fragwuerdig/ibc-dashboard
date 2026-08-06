import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ChainConfig } from '../../src/config/chains.js';
import { loadConfig } from '../../src/config/env.js';
import { readCursor } from '../../src/db/cursors.js';
import { listOpenGaps } from '../../src/db/gaps.js';
import { withTransaction, type DbPool } from '../../src/db/pool.js';
import { walkChain, type WalkOptions } from '../../src/ingest/orchestrator.js';
import { restartDelayMs, runJob, type IngestJob } from '../../src/ingest/pipeline.js';
import { RpcClient } from '../../src/rpc/client.js';
import { setupDb, truncateAll, TEST_DATABASE_URL } from '../db/helpers.js';

const pool: DbPool = await setupDb();
const config = loadConfig({ DATABASE_URL: TEST_DATABASE_URL, BACKFILL_WINDOW: '1000' });

const chain = (id: string): ChainConfig => ({
  id: id as ChainConfig['id'],
  rpcUrl: 'https://node.test',
  floorHeight: 1000,
  backfillPriority: 0,
  blockTimeSeconds: 6,
});

function json(result: unknown): Response {
  return new Response(JSON.stringify({ jsonrpc: '2.0', id: -1, result }), { status: 200 });
}

/**
 * A node that crashes on tx_search below `brokenBelow`, mirroring the Osmosis
 * failure: the block store retains the heights but the tx index does not
 * cover them, and querying them returns a nil pointer dereference.
 */
function crashingNode(opts: { earliest: number; latest: number; brokenBelow: number }) {
  const calls = { txSearch: 0 };
  const fetchImpl = async (input: unknown): Promise<Response> => {
    const url = new URL(String(input));

    if (url.pathname === '/status') {
      return json({
        node_info: { network: 'osmosis-1' },
        sync_info: {
          earliest_block_height: String(opts.earliest),
          latest_block_height: String(opts.latest),
          earliest_block_time: '2025-12-18T00:00:00Z',
          latest_block_time: '2026-08-05T00:00:00Z',
        },
      });
    }

    if (url.pathname === '/tx_search') {
      calls.txSearch += 1;
      const min = Number(/tx\.height >= (\d+)/.exec(url.searchParams.get('query') ?? '')?.[1] ?? 0);
      if (min < opts.brokenBelow) {
        return json0({
          code: -32603,
          message: 'Internal error',
          data: 'runtime error: invalid memory address or nil pointer dereference',
        });
      }
      return json({ total_count: '0', txs: [] });
    }

    if (url.pathname === '/blockchain') {
      return json({ last_height: String(opts.latest), block_metas: [] });
    }
    return new Response('not found', { status: 404 });
  };

  return { fetchImpl: fetchImpl as unknown as typeof fetch, calls };
}

function json0(error: unknown): Response {
  return new Response(JSON.stringify({ jsonrpc: '2.0', id: -1, error }), { status: 200 });
}

function client(fetchImpl: typeof fetch): RpcClient {
  return new RpcClient({
    chainId: 'osmosis-1',
    baseUrl: 'https://node.test',
    concurrency: 4,
    maxRetries: 0,
    fetchImpl,
    sleepImpl: async () => undefined,
  });
}

/** These suites cover the walk's failure containment and per-chain
 *  supervision. What a window does with its transactions is covered by the
 *  capture and derive suites. */
const WALK: WalkOptions = { phase: 'capture', processWindow: async () => undefined };
const WALK_JOB: IngestJob = { name: 'test', ...WALK };

beforeEach(() => truncateAll(pool));
afterAll(() => pool.end());

describe('window failure containment', () => {
  it('isolates an unreadable range instead of failing the whole chain', async () => {
    // Broken: [1000, 1300). Readable: [1300, 5000).
    const node = crashingNode({ earliest: 1000, latest: 5000, brokenBelow: 1300 });
    const outcome = await walkChain(chain('osmosis-1'), client(node.fetchImpl), {
      chains: [], config, pool,
    }, WALK);

    expect(outcome.status).toBe('complete');
    expect(outcome.lastHeight).toBe(5000);

    const gaps = await listOpenGaps(pool, 'osmosis-1');
    expect(gaps.length).toBeGreaterThan(0);

    // Only the broken portion is given up on, not the whole chain.
    const lost = gaps.reduce((n, g) => n + (Number(g.to_height) - Number(g.from_height)), 0);
    expect(lost).toBeLessThanOrEqual(512);
    expect(Math.min(...gaps.map((g) => Number(g.from_height)))).toBeGreaterThanOrEqual(1000);
    expect(Math.max(...gaps.map((g) => Number(g.to_height)))).toBeLessThanOrEqual(1408);
  });

  it('records the node error so the gap is diagnosable', async () => {
    const node = crashingNode({ earliest: 1000, latest: 2000, brokenBelow: 1200 });
    await walkChain(chain('osmosis-1'), client(node.fetchImpl), { chains: [], config, pool }, WALK);

    const gaps = await listOpenGaps(pool, 'osmosis-1');
    expect(gaps[0]?.reason).toMatch(/nil pointer dereference/);
  });

  it('advances the cursor past an unreadable range so progress continues', async () => {
    const node = crashingNode({ earliest: 1000, latest: 4000, brokenBelow: 1500 });
    await walkChain(chain('osmosis-1'), client(node.fetchImpl), { chains: [], config, pool }, WALK);

    expect(await readCursor(pool, 'osmosis-1', 'capture')).toBe(4000);
  });

  it('bumps the attempt count rather than duplicating a repeated gap', async () => {
    const node = crashingNode({ earliest: 1000, latest: 2000, brokenBelow: 1200 });
    const deps = { chains: [], config, pool };

    await walkChain(chain('osmosis-1'), client(node.fetchImpl), deps, WALK);
    const first = await listOpenGaps(pool, 'osmosis-1');

    await pool.query('DELETE FROM chain_cursors');
    await walkChain(chain('osmosis-1'), client(node.fetchImpl), deps, WALK);
    const second = await listOpenGaps(pool, 'osmosis-1');

    expect(second).toHaveLength(first.length);
    expect(second[0]?.attempts).toBe(2);
  });

  it('does not turn a database failure into a gap record', async () => {
    // A write failure means the range was never stored; recording it as
    // unreadable would blame the node for our own outage.
    const node = crashingNode({ earliest: 1000, latest: 2000, brokenBelow: 0 });
    const broken = {
      query: pool.query.bind(pool),
      connect: () => Promise.reject(new Error('db down')),
    } as unknown as DbPool;

    // A processor that writes, so the broken pool is actually reached.
    const writing: WalkOptions = {
      phase: 'capture',
      processWindow: (_chain, d) => withTransaction(d.pool, async () => undefined),
    };

    await expect(
      walkChain(chain('osmosis-1'), client(node.fetchImpl), { chains: [], config, pool: broken }, writing),
    ).rejects.toThrow('db down');

    expect(await listOpenGaps(pool, 'osmosis-1')).toHaveLength(0);
  });
});

describe('chain supervision', () => {
  it('retries a chain that fails rather than abandoning it', async () => {
    let attempts = 0;
    const sleep = vi.fn(async () => undefined);

    await runJob(WALK_JOB, {
      chains: [chain('osmosis-1')],
      config,
      pool,
      maxAttempts: 3,
      maxTailPolls: 0,
      sleepImpl: sleep,
      makeClient: () => {
        attempts += 1;
        // Fails at /status, which is not a contained source failure.
        return client((async () => new Response('down', { status: 503 })) as unknown as typeof fetch);
      },
    });

    expect(attempts).toBe(3);
  });

  it('keeps a healthy chain running while another keeps failing', async () => {
    const healthy = crashingNode({ earliest: 1000, latest: 1500, brokenBelow: 0 });
    let healthyRuns = 0;

    await runJob(WALK_JOB, {
      chains: [chain('osmosis-1'), chain('columbus-5')],
      config,
      pool,
      maxAttempts: 2,
      maxTailPolls: 0,
      sleepImpl: async () => undefined,
      makeClient: (c) => {
        if (c.id === 'columbus-5') {
          healthyRuns += 1;
          return client(healthy.fetchImpl);
        }
        return client((async () => new Response('down', { status: 503 })) as unknown as typeof fetch);
      },
    });

    // The healthy chain committed its cursor despite the other chain failing.
    expect(healthyRuns).toBeGreaterThan(0);
    expect(await readCursor(pool, 'columbus-5', 'capture')).toBe(1500);
  });

  it('stops promptly on the shutdown signal', async () => {
    const controller = new AbortController();
    controller.abort();
    let made = 0;

    await runJob(WALK_JOB, {
      chains: [chain('osmosis-1')],
      config,
      pool,
      signal: controller.signal,
      maxTailPolls: 0,
      sleepImpl: async () => undefined,
      makeClient: () => {
        made += 1;
        return client((async () => new Response('down', { status: 503 })) as unknown as typeof fetch);
      },
    });

    expect(made).toBe(0);
  });
});

describe('restartDelayMs', () => {
  it('backs off as failures accumulate', () => {
    expect(restartDelayMs(1)).toBe(15_000);
    expect(restartDelayMs(2)).toBe(30_000);
    expect(restartDelayMs(3)).toBe(60_000);
  });

  it('caps so a chain keeps being retried', () => {
    expect(restartDelayMs(50)).toBe(5 * 60_000);
  });
});
