import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createApiServer } from '../../src/api/server.js';
import { loadConfig } from '../../src/config/env.js';
import { insertLegs, insertSends } from '../../src/db/legs.js';
import { withTransaction, type DbPool } from '../../src/db/pool.js';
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

async function seedAcknowledged(sequence: string) {
  await withTransaction(pool, async (client) => {
    await insertSends(client, [makeSend('columbus-5', { sequence })]);
    await insertLegs(client, [
      makeLeg('osmosis-1', 'receive', { sequence, relayer: 'osmo1relayer' }),
      makeLeg('columbus-5', 'acknowledge', { sequence, relayer: 'terra1relayer' }),
    ]);
  });
}

describe('GET /api/v1/packet', () => {
  it('returns the hops of an acknowledged packet in lifecycle order', async () => {
    await seedAcknowledged('428');

    const { status, body } = await get('/api/v1/packet?chain=columbus-5&channel=channel-1&sequence=428');

    expect(status).toBe(200);
    expect(body.result).toBe('acknowledged');
    expect(body.srcChain).toBe('columbus-5');
    expect(body.dstChain).toBe('osmosis-1');
    expect(body.hops.map((h: { kind: string }) => h.kind)).toEqual([
      'transfer',
      'receive',
      'acknowledge',
    ]);
  });

  it('answers identically from either end of the channel pair', async () => {
    await seedAcknowledged('428');

    const fromSource = await get('/api/v1/packet?chain=columbus-5&channel=channel-1&sequence=428');
    const fromDestination = await get('/api/v1/packet?chain=osmosis-1&channel=channel-72&sequence=428');

    expect(fromDestination).toEqual(fromSource);
  });

  it('returns 404 for a packet nobody indexed, not an empty cycle', async () => {
    const { status, body } = await get('/api/v1/packet?chain=columbus-5&channel=channel-1&sequence=1');

    expect(status).toBe(404);
    expect(body.error).toMatch(/no packet indexed/);
    expect(body.code).toBe('packet_not_found');
    expect(body.hops).toBeUndefined();
  });

  it('does not mark an unknown route as a missing packet', async () => {
    // Both answer 404. A client that cannot tell them apart reports "no such
    // packet" when talking to an API that predates this endpoint.
    const { status, body } = await get('/api/v1/no_such_route');

    expect(status).toBe(404);
    expect(body.code).toBeUndefined();
  });

  it('rejects a missing sequence', async () => {
    const { status, body } = await get('/api/v1/packet?chain=columbus-5&channel=channel-1');
    expect(status).toBe(400);
    expect(body.error).toMatch(/sequence is required/);
  });

  it('rejects a non-numeric sequence', async () => {
    const { status, body } = await get(
      '/api/v1/packet?chain=columbus-5&channel=channel-1&sequence=abc',
    );
    expect(status).toBe(400);
    expect(body.error).toMatch(/positive integer/);
  });

  it('rejects a missing chain or channel', async () => {
    expect((await get('/api/v1/packet?channel=channel-1&sequence=1')).status).toBe(400);
    expect((await get('/api/v1/packet?chain=columbus-5&sequence=1')).status).toBe(400);
  });

  it('returns 404 rather than 400 for an unknown chain', async () => {
    // A well-formed key for a chain this dashboard does not index is a packet
    // nobody has, which is the same answer as any other unknown packet.
    const { status } = await get('/api/v1/packet?chain=stargaze-1&channel=channel-1&sequence=1');
    expect(status).toBe(404);
  });

  it('preserves a sequence beyond the safe integer range', async () => {
    const sequence = '9007199254740993';
    await seedAcknowledged(sequence);

    const { body } = await get(
      `/api/v1/packet?chain=columbus-5&channel=channel-1&sequence=${sequence}`,
    );
    expect(body.sequence).toBe(sequence);
  });
});
