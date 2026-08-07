import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import type { ChainConfig } from '../../src/config/chains.js';
import { loadConfig } from '../../src/config/env.js';
import { readCursor, resetCursor, writeCursor } from '../../src/db/cursors.js';
import { recordGap } from '../../src/db/gaps.js';
import type { DbPool } from '../../src/db/pool.js';
import { openSegment } from '../../src/archive/writer.js';
import { deriveAvailable, shouldRefreshTopology } from '../../src/ingest/derive.js';
import { setupDb, truncateAll, TEST_DATABASE_URL } from '../db/helpers.js';

const pool: DbPool = await setupDb();
let root: string;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'ibc-derive-'));
  await truncateAll(pool);
});

afterAll(() => pool.end());

const chain: ChainConfig = {
  id: 'columbus-5' as ChainConfig['id'],
  rpcUrl: 'https://node.test',
  floorHeight: 1000,
  backfillPriority: 0,
  blockTimeSeconds: 6,
};

function deps() {
  return {
    chains: [chain],
    config: loadConfig({ DATABASE_URL: TEST_DATABASE_URL, ARCHIVE_DIR: root }),
    pool,
  };
}

const attrs = (r: Record<string, string>) => Object.entries(r).map(([key, value]) => ({ key, value }));

function relayTx(hash: string, height: number, sequence: string, fee = '18452874uluna') {
  return {
    hash,
    height: String(height),
    tx_result: {
      code: 0,
      events: [
        { type: 'tx', attributes: attrs({ fee, fee_payer: 'terra1relayer' }) },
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

/** A relay carrying two acknowledgements under one fee. */
function batchedTx(hash: string, height: number) {
  return {
    hash,
    height: String(height),
    tx_result: {
      code: 0,
      events: [
        { type: 'tx', attributes: attrs({ fee: '50432uosmo', acc_seq: 'terra1relayer/3' }) },
        ...[0, 1].flatMap((i) => [
          { type: 'message', attributes: attrs({ msg_index: String(i), action: '/ibc.core.channel.v1.MsgAcknowledgement', sender: 'terra1relayer' }) },
          {
            type: 'acknowledge_packet',
            attributes: attrs({
              msg_index: String(i),
              packet_sequence: String(500 + i),
              packet_src_port: 'transfer',
              packet_src_channel: 'channel-1',
              packet_dst_port: 'transfer',
              packet_dst_channel: 'channel-72',
            }),
          },
        ]),
      ],
    },
  };
}

/** A user starting a transfer: the sender pays, and nothing is relayed. */
function sendTx(hash: string, height: number, sequence: string, fee = '4500000uluna') {
  return {
    hash,
    height: String(height),
    tx_result: {
      code: 0,
      events: [
        { type: 'tx', attributes: attrs({ fee, fee_payer: 'terra1sender' }) },
        { type: 'message', attributes: attrs({ msg_index: '0', action: '/ibc.applications.transfer.v1.MsgTransfer', sender: 'terra1sender' }) },
        {
          type: 'send_packet',
          attributes: attrs({
            msg_index: '0',
            packet_sequence: sequence,
            packet_src_port: 'transfer',
            packet_src_channel: 'channel-1',
            packet_dst_port: 'transfer',
            packet_dst_channel: 'channel-72',
            packet_data: JSON.stringify({
              denom: 'uluna',
              amount: '1000000',
              sender: 'terra1sender',
              receiver: 'osmo1receiver',
            }),
          }),
        },
      ],
    },
  };
}

async function archive(range: { minHeight: number; maxHeight: number }, txs: unknown[]) {
  const segment = await openSegment(root, 'columbus-5', range);
  for (const tx of txs) {
    segment.write({
      chainId: 'columbus-5',
      tx: tx as never,
      time: '2026-07-01T12:00:00.000Z',
    });
  }
  await segment.commit();
}

async function counts() {
  const { rows } = await pool.query(
    `SELECT (SELECT COUNT(*) FROM relay_legs)::int       AS legs,
            (SELECT COUNT(*) FROM relay_txs)::int        AS txs,
            (SELECT COUNT(*) FROM daily_leg_counts)::int AS leg_buckets,
            (SELECT COALESCE(SUM(leg_count),0) FROM daily_leg_counts)::int AS leg_total,
            (SELECT COALESCE(SUM(amount),0)::text FROM daily_relay_fees)   AS fee_total,
            (SELECT COUNT(*) FROM packet_sends)::int    AS sends,
            (SELECT COUNT(*) FROM transfer_txs)::int    AS sender_txs,
            (SELECT COUNT(*) FROM transfers)::int       AS transfers`,
  );
  return rows[0];
}

describe('deriveAvailable', () => {
  it('derives legs and fees from an archived segment', async () => {
    await archive({ minHeight: 1000, maxHeight: 2000 }, [relayTx('AAA', 1500, '1')]);
    await writeCursor(pool, 'columbus-5', 'capture', 2000);

    expect(await deriveAvailable(chain, deps())).toBe(true);
    expect(await counts()).toMatchObject({ legs: 1, txs: 1, leg_total: 1, fee_total: '18452874' });
    expect(await readCursor(pool, 'columbus-5', 'derive')).toBe(2000);
  });

  it('records one fee for a batched relay carrying several legs', async () => {
    await archive({ minHeight: 1000, maxHeight: 2000 }, [batchedTx('BATCH', 1500)]);
    await writeCursor(pool, 'columbus-5', 'capture', 2000);
    await deriveAvailable(chain, deps());

    expect(await counts()).toMatchObject({ legs: 2, txs: 1, fee_total: '50432' });
  });

  it('separates the sender fee from the relayer fee in one segment', async () => {
    await archive({ minHeight: 1000, maxHeight: 2000 }, [
      sendTx('SEND', 1400, '1'),
      relayTx('RELAY', 1500, '1'),
    ]);
    await writeCursor(pool, 'columbus-5', 'capture', 2000);
    await deriveAvailable(chain, deps());

    // One row in each table, and the relaying total carries only the relayer's
    // fee -- the sender's 4500000uluna is nowhere in it.
    expect(await counts()).toMatchObject({
      txs: 1,
      sender_txs: 1,
      fee_total: '18452874',
    });

    const { rows } = await pool.query<{ payer: string; fee: Array<{ amount: string }> }>(
      'SELECT payer, fee FROM transfer_txs',
    );
    expect(rows[0]).toMatchObject({ payer: 'terra1sender' });
    expect(rows[0]!.fee).toEqual([{ denom: 'uluna', amount: '4500000' }]);
  });

  it('is idempotent: re-deriving changes no rows and no totals', async () => {
    await archive({ minHeight: 1000, maxHeight: 2000 }, [
      sendTx('SEND', 1400, '1'),
      relayTx('AAA', 1500, '1'),
    ]);
    await writeCursor(pool, 'columbus-5', 'capture', 2000);

    await deriveAvailable(chain, deps());
    const first = await counts();

    await resetCursor(pool, 'columbus-5', 'derive');
    await deriveAvailable(chain, deps());

    expect(await counts()).toEqual(first);
  });

  it('recovers sender fees a previous derive never captured', async () => {
    // The backfill in one test: history derived without sender fees, then
    // replayed from the archive to fill them in, leaving everything else alone.
    await archive({ minHeight: 1000, maxHeight: 2000 }, [
      sendTx('SEND', 1400, '1'),
      relayTx('AAA', 1500, '1'),
    ]);
    await writeCursor(pool, 'columbus-5', 'capture', 2000);
    await deriveAvailable(chain, deps());

    await pool.query('DELETE FROM transfer_txs');
    const without = await counts();
    expect(without.sender_txs).toBe(0);

    await resetCursor(pool, 'columbus-5', 'derive');
    await deriveAvailable(chain, deps());

    const after = await counts();
    expect(after.sender_txs).toBe(1);
    expect(after).toMatchObject({
      legs: without.legs,
      txs: without.txs,
      sends: without.sends,
      transfers: without.transfers,
      leg_total: without.leg_total,
      fee_total: without.fee_total,
    });
  });

  it('resumes a replay that was interrupted part-way', async () => {
    await archive({ minHeight: 1000, maxHeight: 2000 }, [sendTx('SEND1', 1400, '1')]);
    await archive({ minHeight: 2000, maxHeight: 3000 }, [sendTx('SEND2', 2400, '2')]);
    await writeCursor(pool, 'columbus-5', 'capture', 3000);
    await deriveAvailable(chain, deps());
    const first = await counts();

    // Interrupted after the first segment: the cursor commits per segment, so
    // resuming derives the rest exactly once.
    await pool.query('DELETE FROM transfer_txs');
    await resetCursor(pool, 'columbus-5', 'derive');
    await writeCursor(pool, 'columbus-5', 'derive', 2000);
    await deriveAvailable(chain, deps());

    expect(await counts()).toMatchObject({ sender_txs: 1, sends: first.sends });
  });

  it('stops at the capture cursor rather than deriving unarchived heights', async () => {
    await archive({ minHeight: 1000, maxHeight: 2000 }, [relayTx('AAA', 1500, '1')]);
    await archive({ minHeight: 2000, maxHeight: 3000 }, [relayTx('BBB', 2500, '2')]);
    await writeCursor(pool, 'columbus-5', 'capture', 2000);

    await deriveAvailable(chain, deps());

    expect(await readCursor(pool, 'columbus-5', 'derive')).toBe(2000);
    expect((await counts()).legs).toBe(1);
  });

  it('does nothing when capture has not started', async () => {
    await archive({ minHeight: 1000, maxHeight: 2000 }, [relayTx('AAA', 1500, '1')]);

    expect(await deriveAvailable(chain, deps())).toBe(false);
    expect(await readCursor(pool, 'columbus-5', 'derive')).toBeNull();
  });

  it('waits at a hole capture has not filled rather than stepping over it', async () => {
    await archive({ minHeight: 1000, maxHeight: 2000 }, [relayTx('AAA', 1500, '1')]);
    await archive({ minHeight: 3000, maxHeight: 4000 }, [relayTx('CCC', 3500, '3')]);
    await writeCursor(pool, 'columbus-5', 'capture', 4000);

    await deriveAvailable(chain, deps());

    // Stepping over would lose 2000-3000 from the cache with no error.
    expect(await readCursor(pool, 'columbus-5', 'derive')).toBe(2000);
    expect((await counts()).legs).toBe(1);
  });

  it('steps over a hole capture recorded as an unreadable gap', async () => {
    await archive({ minHeight: 1000, maxHeight: 2000 }, [relayTx('AAA', 1500, '1')]);
    await archive({ minHeight: 3000, maxHeight: 4000 }, [relayTx('CCC', 3500, '3')]);
    await writeCursor(pool, 'columbus-5', 'capture', 4000);
    await recordGap(pool, 'columbus-5', 2000, 3000, 'nil pointer dereference');

    await deriveAvailable(chain, deps());

    expect(await readCursor(pool, 'columbus-5', 'derive')).toBe(4000);
    expect((await counts()).legs).toBe(2);
  });

  it('resumes from its own cursor across calls', async () => {
    await archive({ minHeight: 1000, maxHeight: 2000 }, [relayTx('AAA', 1500, '1')]);
    await writeCursor(pool, 'columbus-5', 'capture', 2000);
    await deriveAvailable(chain, deps());

    await archive({ minHeight: 2000, maxHeight: 3000 }, [relayTx('BBB', 2500, '2')]);
    await writeCursor(pool, 'columbus-5', 'capture', 3000);
    expect(await deriveAvailable(chain, deps())).toBe(true);

    expect(await readCursor(pool, 'columbus-5', 'derive')).toBe(3000);
    expect((await counts()).legs).toBe(2);
  });

  it('reports no work when it has caught up', async () => {
    await archive({ minHeight: 1000, maxHeight: 2000 }, [relayTx('AAA', 1500, '1')]);
    await writeCursor(pool, 'columbus-5', 'capture', 2000);

    expect(await deriveAvailable(chain, deps())).toBe(true);
    expect(await deriveAvailable(chain, deps())).toBe(false);
  });

  it('derives a quiet segment and advances past it', async () => {
    await archive({ minHeight: 1000, maxHeight: 2000 }, []);
    await writeCursor(pool, 'columbus-5', 'capture', 2000);

    await deriveAvailable(chain, deps());

    expect(await readCursor(pool, 'columbus-5', 'derive')).toBe(2000);
    expect((await counts()).legs).toBe(0);
  });

  it('records its own progress bounds without touching capture', async () => {
    await archive({ minHeight: 1000, maxHeight: 2000 }, [relayTx('AAA', 1500, '1')]);
    await writeCursor(pool, 'columbus-5', 'capture', 5000);
    await deriveAvailable(chain, deps());

    const { rows } = await pool.query(
      `SELECT phase, floor_height::int AS floor, head_height::int AS head, last_height::int AS last
       FROM chain_cursors WHERE chain_id = 'columbus-5' ORDER BY phase`,
    );
    const derive = rows.find((r) => r.phase === 'derive');
    expect(derive).toMatchObject({ floor: 1000, head: 5000, last: 2000 });
    expect(rows.find((r) => r.phase === 'capture')?.last).toBe(5000);
  });

  it('needs no network: nothing here opens a socket', async () => {
    // A fetch reaching the network would throw, since no stub is installed.
    const original = globalThis.fetch;
    globalThis.fetch = (() => {
      throw new Error('derivation must not use the network');
    }) as unknown as typeof fetch;

    try {
      await archive({ minHeight: 1000, maxHeight: 2000 }, [relayTx('AAA', 1500, '1')]);
      await writeCursor(pool, 'columbus-5', 'capture', 2000);
      await expect(deriveAvailable(chain, deps())).resolves.toBe(true);
    } finally {
      globalThis.fetch = original;
    }
  });
});

describe('derive matches what live ingestion produced', () => {
  it('produces the same legs, fees, and rollup totals from the same transactions', async () => {
    // The archive is the source of truth, so deriving from it must reproduce
    // what the pipeline wrote directly from the same payloads.
    const txs = [relayTx('AAA', 1500, '1'), batchedTx('BATCH', 1600), relayTx('CCC', 1700, '9')];

    await archive({ minHeight: 1000, maxHeight: 2000 }, txs);
    await writeCursor(pool, 'columbus-5', 'capture', 2000);
    await deriveAvailable(chain, deps());
    const derived = await counts();

    expect(derived).toMatchObject({ legs: 4, txs: 3 });
    expect(derived.leg_total).toBe(4);
    // Two 18452874uluna relays plus one 50432uosmo batch.
    const { rows } = await pool.query(
      `SELECT denom, SUM(amount)::text AS amount FROM daily_relay_fees GROUP BY denom ORDER BY denom`,
    );
    expect(rows).toEqual([
      { denom: 'uluna', amount: '36905748' },
      { denom: 'uosmo', amount: '50432' },
    ]);
  });
});

/**
 * Relearning topology scans both raw tables and re-derives every transfer
 * still missing a destination chain -- a set that only grows. Running it per
 * segment makes derivation slower every day, which is the decay this cadence
 * exists to prevent.
 */
describe('topology refresh cadence', () => {
  const MINUTE = 60_000;

  it('does not refresh when nothing was derived', () => {
    expect(shouldRefreshTopology({ segmentsSince: 0, lastRefreshAt: 0 }, 10 * MINUTE)).toBe(false);
  });

  it('does not refresh after a single segment moments after the last one', () => {
    // The steady state: derivation follows capture one segment at a time, and
    // must not pay a full rescan for each.
    const now = 100 * MINUTE;
    expect(shouldRefreshTopology({ segmentsSince: 1, lastRefreshAt: now - 1000 }, now)).toBe(false);
  });

  it('refreshes once the segment count is reached', () => {
    const now = 100 * MINUTE;
    expect(shouldRefreshTopology({ segmentsSince: 100, lastRefreshAt: now }, now)).toBe(true);
  });

  it('refreshes a short run once the interval has passed', () => {
    // A catch-up that finished with only a few segments still resolves the
    // destination chain of packets whose receive leg was never indexed.
    const now = 100 * MINUTE;
    expect(shouldRefreshTopology({ segmentsSince: 3, lastRefreshAt: now - 6 * MINUTE }, now)).toBe(true);
  });

  it('bounds refreshes to one per interval however many segments arrive', () => {
    // Simulates the steady state: one segment per call, called constantly.
    let state = { segmentsSince: 0, lastRefreshAt: 0 };
    let refreshes = 0;
    for (let tick = 0; tick < 600; tick++) {
      const now = tick * 10_000; // a segment every ten seconds for 100 minutes
      state.segmentsSince += 1;
      if (shouldRefreshTopology(state, now)) {
        refreshes += 1;
        state = { segmentsSince: 0, lastRefreshAt: now };
      }
    }
    // 100 minutes at a five-minute floor: about twenty, not six hundred.
    expect(refreshes).toBeLessThanOrEqual(21);
    expect(refreshes).toBeGreaterThan(0);
  });
});
