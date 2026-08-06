import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createApiServer } from '../../src/api/server.js';
import { loadConfig } from '../../src/config/env.js';
import { insertLegs, insertSends } from '../../src/db/legs.js';
import { withTransaction, type DbPool } from '../../src/db/pool.js';
import { bumpRollups } from '../../src/db/rollups.js';
import { deriveTransfersForKeys, refreshChannelPeers } from '../../src/db/transfers.js';
import { makeLeg, makeSend, setupDb, truncateAll, TEST_DATABASE_URL } from '../db/helpers.js';

const pool: DbPool = await setupDb();
const config = loadConfig({ DATABASE_URL: TEST_DATABASE_URL });

let server: Server;
let base: string;

beforeAll(async () => {
  server = createApiServer(pool, config);
  await new Promise<void>((resolve) => server.listen(0, resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
  await pool.end();
});

beforeEach(() => truncateAll(pool));

async function get(path: string): Promise<{ status: number; body: any }> {
  const res = await fetch(base + path);
  return { status: res.status, body: await res.json() };
}

async function ingest(
  sends: ReturnType<typeof makeSend>[],
  legs: ReturnType<typeof makeLeg>[],
): Promise<void> {
  await withTransaction(pool, async (client) => {
    if (sends.length) await insertSends(client, sends);
    if (legs.length) bumpRollups(client, await insertLegs(client, legs));
    await refreshChannelPeers(client);
    await deriveTransfersForKeys(client, [...sends, ...legs]);
  });
}

/** A complete, servable transfer plus its legs. */
async function seedTransfer(sequence: string, options: { relayer?: string; when?: Date } = {}) {
  const when = options.when ?? new Date('2026-07-15T12:00:00Z');
  await ingest(
    [makeSend('columbus-5', { sequence, time: when })],
    [
      makeLeg('osmosis-1', 'receive', { sequence, time: when, relayer: options.relayer }),
      makeLeg('columbus-5', 'acknowledge', { sequence, time: when, relayer: options.relayer }),
    ],
  );
}

describe('/api/v1/transfers', () => {
  it('returns exactly the fields TransferResponse declares', async () => {
    await seedTransfer('1');
    const { body } = await get('/api/v1/transfers');

    expect(body).toHaveLength(1);
    expect(Object.keys(body[0]).sort()).toEqual(
      [
        'amount', 'completed', 'denom', 'dest_channel', 'from_chain', 'from_tx',
        'initiated', 'relayer_acknowledge', 'relayer_receive', 'relayer_timeout',
        'result_tx', 'result_type', 'seq', 'src_channel', 'to_chain', 'to_tx',
      ].sort(),
    );
  });

  it('emits null rather than omitting absent optional fields', async () => {
    await ingest(
      [makeSend('columbus-5', { sequence: '2' })],
      [makeLeg('columbus-5', 'timeout', { sequence: '2' })],
    );
    const { body } = await get('/api/v1/transfers');

    expect(body[0]).toHaveProperty('to_tx', null);
    expect(body[0]).toHaveProperty('relayer_receive', null);
    expect(body[0]).toHaveProperty('relayer_acknowledge', null);
    expect(body[0].result_type).toBe('timedout');
  });

  it('serialises amount as a base-unit string without precision loss', async () => {
    await ingest(
      [makeSend('columbus-5', { sequence: '3', amount: '1234567890123456789', denom: 'weth-wei' })],
      [makeLeg('columbus-5', 'acknowledge', { sequence: '3' })],
    );
    const { body } = await get('/api/v1/transfers');

    expect(body[0].amount).toBe('1234567890123456789');
    expect(typeof body[0].amount).toBe('string');
  });

  it('returns seq as a string', async () => {
    await seedTransfer('4211');
    const { body } = await get('/api/v1/transfers');
    expect(body[0].seq).toBe('4211');
  });

  it('preserves a trace-path denom unmodified', async () => {
    await ingest(
      [makeSend('columbus-5', { sequence: '5', denom: 'transfer/channel-72/uluna' })],
      [makeLeg('columbus-5', 'acknowledge', { sequence: '5' })],
    );
    const { body } = await get('/api/v1/transfers');
    expect(body[0].denom).toBe('transfer/channel-72/uluna');
  });

  it('excludes transfers with no terminal leg', async () => {
    await ingest([makeSend('columbus-5', { sequence: '6' })], []);
    const { body } = await get('/api/v1/transfers');
    expect(body).toEqual([]);
  });

  it('filters by source and destination chain', async () => {
    await seedTransfer('7');
    expect((await get('/api/v1/transfers?fromChain=columbus-5')).body).toHaveLength(1);
    expect((await get('/api/v1/transfers?toChain=osmosis-1')).body).toHaveLength(1);
    expect((await get('/api/v1/transfers?fromChain=osmosis-1')).body).toHaveLength(0);
  });

  it('returns an empty array for an unknown chain rather than erroring', async () => {
    await seedTransfer('8');
    const { status, body } = await get('/api/v1/transfers?fromChain=cosmoshub-4');
    expect(status).toBe(200);
    expect(body).toEqual([]);
  });

  it('honours an inclusive second-precision date range', async () => {
    // Covers AE7.
    await seedTransfer('9', { when: new Date('2026-07-01T00:00:00Z') });
    await seedTransfer('10', { when: new Date('2026-07-31T23:59:59Z') });
    await seedTransfer('11', { when: new Date('2026-08-01T00:00:01Z') });

    const start = Math.floor(Date.UTC(2026, 6, 1, 0, 0, 0) / 1000);
    const end = Math.floor(Date.UTC(2026, 6, 31, 23, 59, 59) / 1000);
    const { body } = await get(`/api/v1/transfers?timestampStart=${start}&timestampEnd=${end}`);

    expect(body).toHaveLength(2);
  });

  it('pages without overlap or gaps', async () => {
    for (let i = 0; i < 5; i++) {
      await seedTransfer(String(100 + i), { when: new Date(Date.UTC(2026, 6, 10, 0, 0, i)) });
    }
    const first = (await get('/api/v1/transfers?limit=2&page=0')).body;
    const second = (await get('/api/v1/transfers?limit=2&page=1')).body;
    const third = (await get('/api/v1/transfers?limit=2&page=2')).body;

    const seqs = [...first, ...second, ...third].map((r: any) => r.seq);
    expect(seqs).toHaveLength(5);
    expect(new Set(seqs).size).toBe(5);
  });

  it('orders newest first', async () => {
    await seedTransfer('20', { when: new Date('2026-07-01T00:00:00Z') });
    await seedTransfer('21', { when: new Date('2026-07-02T00:00:00Z') });
    const { body } = await get('/api/v1/transfers');
    expect(body.map((r: any) => r.seq)).toEqual(['21', '20']);
  });

  it('clamps an absurd limit', async () => {
    await seedTransfer('30');
    const { status } = await get('/api/v1/transfers?limit=999999999');
    expect(status).toBe(200);
  });
});

describe('/api/v1/relay_txs', () => {
  it('returns exactly the fields TransactionResponse declares', async () => {
    await ingest([], [makeLeg('columbus-5', 'receive', { sequence: '1' })]);
    const { body } = await get('/api/v1/relay_txs');

    expect(Object.keys(body[0]).sort()).toEqual(
      ['chain_id', 'dest_channel', 'dest_port', 'relayer', 'sequence', 'src_channel', 'src_port', 'time', 'tx', 'tx_type'].sort(),
    );
    expect(body[0].tx_type).toBe('receive');
    expect(typeof body[0].sequence).toBe('string');
  });

  it('treats an empty relayers parameter as no filter', async () => {
    // Covers AE1/R2: the frontend sends `relayers=` for "All Relayers".
    await ingest([], [
      makeLeg('columbus-5', 'receive', { sequence: '1', relayer: 'terra1a' }),
      makeLeg('columbus-5', 'receive', { sequence: '2', relayer: 'terra1b' }),
    ]);

    expect((await get('/api/v1/relay_txs?relayers=')).body).toHaveLength(2);
    expect((await get('/api/v1/relay_txs')).body).toHaveLength(2);
  });

  it('filters to a comma-joined relayer set', async () => {
    await ingest([], [
      makeLeg('columbus-5', 'receive', { sequence: '1', relayer: 'terra1a' }),
      makeLeg('columbus-5', 'receive', { sequence: '2', relayer: 'terra1b' }),
      makeLeg('columbus-5', 'receive', { sequence: '3', relayer: 'terra1c' }),
    ]);
    const { body } = await get('/api/v1/relay_txs?relayers=terra1a,terra1c');
    expect(body.map((r: any) => r.relayer).sort()).toEqual(['terra1a', 'terra1c']);
  });

  it('filters by chain', async () => {
    await ingest([], [
      makeLeg('columbus-5', 'receive', { sequence: '1' }),
      makeLeg('osmosis-1', 'receive', { sequence: '2' }),
    ]);
    expect((await get('/api/v1/relay_txs?chain=osmosis-1')).body).toHaveLength(1);
  });

  it('pages without overlap across a fixed filter set', async () => {
    // Covers AE2.
    for (let i = 0; i < 6; i++) {
      await ingest([], [makeLeg('columbus-5', 'receive', {
        sequence: String(i), time: new Date(Date.UTC(2026, 6, 10, 0, 0, i)),
      })]);
    }
    const p0 = (await get('/api/v1/relay_txs?limit=3&page=0')).body;
    const p1 = (await get('/api/v1/relay_txs?limit=3&page=1')).body;
    const hashes = [...p0, ...p1].map((r: any) => r.tx);

    expect(hashes).toHaveLength(6);
    expect(new Set(hashes).size).toBe(6);
  });
});

describe('/api/v1/binned_txs', () => {
  it('returns thirty buckets with zero-filled quiet days', async () => {
    // Covers AE3.
    const today = new Date();
    await ingest([], [
      makeLeg('columbus-5', 'receive', { sequence: '1', time: today }),
      makeLeg('columbus-5', 'receive', { sequence: '2', time: today }),
    ]);

    const { body } = await get('/api/v1/binned_txs?relayers=');
    expect(body).toHaveLength(30);
    expect(body.filter((b: any) => b.tx_count === 0)).toHaveLength(29);
    expect(body.at(-1).tx_count).toBe(2);
  });

  it('returns tx_count as a number, unlike amount_txs count', async () => {
    const { body } = await get('/api/v1/binned_txs');
    expect(typeof body[0].tx_count).toBe('number');
    expect(typeof body[0].day).toBe('string');
  });

  it('returns days in ascending order', async () => {
    const { body } = await get('/api/v1/binned_txs');
    const days = body.map((b: any) => b.day);
    expect([...days].sort()).toEqual(days);
  });

  it('aggregates all relayers when the parameter is empty', async () => {
    const today = new Date();
    await ingest([], [
      makeLeg('columbus-5', 'receive', { sequence: '1', time: today, relayer: 'terra1a' }),
      makeLeg('columbus-5', 'receive', { sequence: '2', time: today, relayer: 'terra1b' }),
    ]);
    const { body } = await get('/api/v1/binned_txs?relayers=');
    expect(body.at(-1).tx_count).toBe(2);
  });
});

describe('/api/v1/amount_txs', () => {
  it('returns all three lowercase types with string counts', async () => {
    await ingest([], [
      makeLeg('columbus-5', 'receive', { sequence: '1' }),
      makeLeg('columbus-5', 'acknowledge', { sequence: '2' }),
    ]);
    const { body } = await get('/api/v1/amount_txs?relayers=');

    expect(body.map((r: any) => r.type)).toEqual(['receive', 'acknowledge', 'timeout']);
    expect(body.every((r: any) => typeof r.count === 'string')).toBe(true);
    expect(Object.fromEntries(body.map((r: any) => [r.type, r.count]))).toEqual({
      receive: '1', acknowledge: '1', timeout: '0',
    });
  });

  it('keeps all three types present for a relayer with no timeouts', async () => {
    await ingest([], [makeLeg('columbus-5', 'receive', { sequence: '1', relayer: 'terra1solo' })]);
    const { body } = await get('/api/v1/amount_txs?relayers=terra1solo');
    expect(body).toHaveLength(3);
  });
});

describe('service endpoints', () => {
  it('reports health when the database is reachable', async () => {
    const { status, body } = await get('/health');
    expect(status).toBe(200);
    expect(body).toEqual({ status: 'ok' });
  });

  it('returns 404 for an unknown path', async () => {
    expect((await get('/api/v1/nope')).status).toBe(404);
  });

  it('sets a CORS header so the dashboard can call it', async () => {
    const res = await fetch(`${base}/api/v1/amount_txs`);
    expect(res.headers.get('access-control-allow-origin')).toBeTruthy();
  });
});
