import { createReadStream } from 'node:fs';
import { mkdtemp, readdir, rm, chmod, mkdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createGunzip } from 'node:zlib';
import { text } from 'node:stream/consumers';
import { afterAll, afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { ChainConfig } from '../../src/config/chains.js';
import { loadConfig } from '../../src/config/env.js';
import { readCursor, writeCursor } from '../../src/db/cursors.js';
import type { DbPool } from '../../src/db/pool.js';
import { CAPTURE_JOB } from '../../src/ingest/capture.js';
import { runJob } from '../../src/ingest/pipeline.js';
import { RpcClient } from '../../src/rpc/client.js';
import type { ArchiveRecord } from '../../src/archive/writer.js';
import { parseSegmentName } from '../../src/archive/paths.js';
import { setupDb, truncateAll, TEST_DATABASE_URL } from '../db/helpers.js';

const pool: DbPool = await setupDb();
let root: string;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'ibc-capture-'));
  await truncateAll(pool);
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

afterAll(() => pool.end());

const chain = (id: string, floor = 100): ChainConfig => ({
  id: id as ChainConfig['id'],
  rpcUrl: 'https://node.test',
  floorHeight: floor,
  backfillPriority: 0,
  blockTimeSeconds: 6,
});

function config(overrides: Record<string, string> = {}) {
  return loadConfig({
    DATABASE_URL: TEST_DATABASE_URL,
    BACKFILL_WINDOW: '1000',
    ARCHIVE_DIR: root,
    ...overrides,
  });
}

const attrs = (r: Record<string, string>) => Object.entries(r).map(([key, value]) => ({ key, value }));

function relayTx(hash: string, height: number, sequence: string) {
  return {
    hash,
    height: String(height),
    tx_result: {
      code: 0,
      events: [
        { type: 'tx', attributes: attrs({ fee: '18452874uluna', fee_payer: 'terra1relayer' }) },
        { type: 'message', attributes: attrs({ msg_index: '0', action: '/ibc.core.channel.v1.MsgRecvPacket', sender: 'terra1relayer' }) },
        {
          type: 'recv_packet',
          attributes: attrs({
            msg_index: '0',
            packet_sequence: sequence,
            packet_src_port: 'transfer',
            packet_src_channel: 'channel-1',
            packet_dst_port: 'transfer',
            packet_dst_channel: 'channel-72',
          }),
        },
      ],
    },
  };
}

interface NodeState {
  earliest: number;
  latest: number;
  txsAt?: Record<number, unknown[]>;
  omitTimes?: boolean;
}

function stubClient(id: string, state: NodeState): RpcClient {
  const fetchImpl = async (input: unknown): Promise<Response> => {
    const url = new URL(String(input));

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
      if (state.omitTimes) return json({ last_height: String(state.latest), block_metas: [] });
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

function deps(chains: ChainConfig[], makeClient: (c: ChainConfig) => RpcClient, cfg = config()) {
  return { chains, config: cfg, pool, makeClient, maxAttempts: 1, maxTailPolls: 0, sleepImpl: async () => undefined };
}

async function segments(chainId: string): Promise<string[]> {
  try {
    return (await readdir(join(root, chainId))).sort();
  } catch {
    return [];
  }
}

async function recordsIn(chainId: string, name: string): Promise<ArchiveRecord[]> {
  const body = await text(createReadStream(join(root, chainId, name)).pipe(createGunzip()));
  return body
    .split('\n')
    .filter((l) => l.length > 0)
    .map((l) => JSON.parse(l) as ArchiveRecord);
}

async function allRecords(chainId: string): Promise<ArchiveRecord[]> {
  const out: ArchiveRecord[] = [];
  for (const name of await segments(chainId)) out.push(...(await recordsIn(chainId, name)));
  return out;
}

describe('capture job', () => {
  it('covers the full floor-to-head range with contiguous segments', async () => {
    await runJob(
      CAPTURE_JOB,
      deps([chain('columbus-5', 1000)], () => stubClient('columbus-5', { earliest: 1000, latest: 4000 })),
    );

    const ranges = (await segments('columbus-5')).map(parseSegmentName);
    expect(ranges.length).toBeGreaterThan(0);
    expect(ranges[0]!.minHeight).toBe(1000);
    expect(ranges[ranges.length - 1]!.maxHeight).toBe(4000);

    // No holes: each segment starts where the previous ended.
    for (let i = 1; i < ranges.length; i++) {
      expect(ranges[i]!.minHeight).toBe(ranges[i - 1]!.maxHeight);
    }
  });

  it('archives every fetched transaction with its block time', async () => {
    await runJob(
      CAPTURE_JOB,
      deps([chain('columbus-5', 1000)], () =>
        stubClient('columbus-5', {
          earliest: 1000,
          latest: 2000,
          txsAt: { 1500: [relayTx('AAA', 1500, '1')], 1600: [relayTx('BBB', 1600, '2')] },
        }),
      ),
    );

    const records = await allRecords('columbus-5');
    expect(records.map((r) => r.tx.hash).sort()).toEqual(['AAA', 'BBB']);
    expect(records[0]!.time).toBe('2026-07-01T12:00:00.000Z');
    expect(records[0]!.chainId).toBe('columbus-5');
  });

  it('archives a transaction once even though it matches several action queries', async () => {
    await runJob(
      CAPTURE_JOB,
      deps([chain('columbus-5', 1000)], () =>
        stubClient('columbus-5', { earliest: 1000, latest: 2000, txsAt: { 1500: [relayTx('AAA', 1500, '1')] } }),
      ),
    );

    expect((await allRecords('columbus-5')).filter((r) => r.tx.hash === 'AAA')).toHaveLength(1);
  });

  it('advances its own cursor and leaves other phases alone', async () => {
    await writeCursor(pool, 'columbus-5', 'backfill', 600);

    await runJob(
      CAPTURE_JOB,
      deps([chain('columbus-5', 1000)], () => stubClient('columbus-5', { earliest: 1000, latest: 2000 })),
    );

    expect(await readCursor(pool, 'columbus-5', 'capture')).toBe(2000);
    expect(await readCursor(pool, 'columbus-5', 'backfill')).toBe(600);
  });

  it('writes an empty segment for a quiet range rather than none', async () => {
    // Derivation must be able to tell "captured and quiet" from "not captured".
    await runJob(
      CAPTURE_JOB,
      deps([chain('columbus-5', 1000)], () => stubClient('columbus-5', { earliest: 1000, latest: 2000 })),
    );

    expect(await segments('columbus-5')).toHaveLength(1);
    expect(await allRecords('columbus-5')).toEqual([]);
  });

  it('resumes at the committed cursor and re-captures no completed range', async () => {
    const state = { earliest: 1000, latest: 3000, txsAt: { 1500: [relayTx('AAA', 1500, '1')] } };
    const partial = config({ BACKFILL_STOP_HEIGHT: '2000' });

    await runJob(CAPTURE_JOB, deps([chain('columbus-5', 1000)], () => stubClient('columbus-5', state), partial));
    expect(await readCursor(pool, 'columbus-5', 'capture')).toBe(2000);
    const first = await segments('columbus-5');

    await runJob(CAPTURE_JOB, deps([chain('columbus-5', 1000)], () => stubClient('columbus-5', state)));

    expect(await readCursor(pool, 'columbus-5', 'capture')).toBe(3000);
    const after = await segments('columbus-5');
    expect(after.slice(0, first.length)).toEqual(first);
    expect(after.length).toBeGreaterThan(first.length);
  });

  it('leaves the cursor where it was when the archive cannot be written', async () => {
    // Advancing over blocks that were never archived would lose them silently,
    // and the pruning floor means they cannot be fetched again later.
    const locked = join(root, 'locked');
    await mkdir(locked);
    await chmod(locked, 0o500);

    const cfg = config({ ARCHIVE_DIR: locked });
    await runJob(
      { ...CAPTURE_JOB, preflight: undefined },
      deps([chain('columbus-5', 1000)], () => stubClient('columbus-5', { earliest: 1000, latest: 2000 }), cfg),
    );

    // The row exists at the floor because the walk records its bounds before
    // processing anything. What matters is that it never reached 2000, which
    // would have stepped over a range nothing archived.
    expect(await readCursor(pool, 'columbus-5', 'capture')).toBe(1000);
    expect(await segments('columbus-5')).toEqual([]);
    await chmod(locked, 0o700);
  });

  it('refuses to start when the archive directory is unwritable', async () => {
    const locked = join(root, 'locked2');
    await mkdir(locked);
    await chmod(locked, 0o500);

    await expect(
      runJob(
        CAPTURE_JOB,
        deps([chain('columbus-5', 1000)], () => stubClient('columbus-5', { earliest: 1000, latest: 2000 }), config({ ARCHIVE_DIR: join(locked, 'archive') })),
      ),
    ).rejects.toThrow();

    await chmod(locked, 0o700);
  });

  it('does not archive a transaction whose block time is unknown', async () => {
    await runJob(
      CAPTURE_JOB,
      deps([chain('columbus-5', 1000)], () =>
        stubClient('columbus-5', {
          earliest: 1000,
          latest: 2000,
          txsAt: { 1500: [relayTx('AAA', 1500, '1')] },
          omitTimes: true,
        }),
      ),
    );

    expect(await allRecords('columbus-5')).toEqual([]);
  });

  it('keeps chains independent when one node is down', async () => {
    const down = new RpcClient({
      chainId: 'osmosis-1',
      baseUrl: 'https://node.test',
      concurrency: 1,
      maxRetries: 0,
      fetchImpl: (async () => new Response('down', { status: 503 })) as unknown as typeof fetch,
      sleepImpl: async () => undefined,
    });

    await runJob(
      CAPTURE_JOB,
      deps([chain('columbus-5', 1000), chain('osmosis-1', 1000)], (c) =>
        c.id === 'osmosis-1' ? down : stubClient('columbus-5', { earliest: 1000, latest: 2000 }),
      ),
    );

    expect(await readCursor(pool, 'columbus-5', 'capture')).toBe(2000);
    expect(await readCursor(pool, 'osmosis-1', 'capture')).toBeNull();
  });

  it('writes no derived rows', async () => {
    await runJob(
      CAPTURE_JOB,
      deps([chain('columbus-5', 1000)], () =>
        stubClient('columbus-5', { earliest: 1000, latest: 2000, txsAt: { 1500: [relayTx('AAA', 1500, '1')] } }),
      ),
    );

    const { rows } = await pool.query(
      `SELECT (SELECT COUNT(*) FROM relay_legs)::int AS legs,
              (SELECT COUNT(*) FROM relay_txs)::int  AS fees`,
    );
    expect(rows[0]).toEqual({ legs: 0, fees: 0 });
  });
});
