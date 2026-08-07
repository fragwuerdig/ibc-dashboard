import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { insertLegs, insertSends, type PersistedLeg, type PersistedSend } from '../../src/db/legs.js';
import { withTransaction, type DbPool } from '../../src/db/pool.js';
import { bumpRollups, rebuildRollups } from '../../src/db/rollups.js';
import {
  deriveAllTransfers,
  deriveTransfersForKeys,
  deriveUnresolvedTransfers,
  rebuildChannelPeers,
} from '../../src/db/transfers.js';
import { makeLeg, makeSend, setupDb, truncateAll } from './helpers.js';

const pool: DbPool = await setupDb();

interface TransferRow {
  from_chain: string;
  to_chain: string | null;
  result_type: string | null;
  from_tx: string | null;
  to_tx: string | null;
  result_tx: string | null;
  relayer_receive: string | null;
  relayer_acknowledge: string | null;
  relayer_timeout: string | null;
  amount: string | null;
  denom: string | null;
  completed: Date | null;
  initiated: Date | null;
}

/** Writes rows the way ingestion does, then correlates. */
async function ingest(sends: PersistedSend[], legs: PersistedLeg[]): Promise<void> {
  await withTransaction(pool, async (client) => {
    if (sends.length) await insertSends(client, sends);
    if (legs.length) {
      const inserted = await insertLegs(client, legs);
      await bumpRollups(client, inserted);
    }
    await deriveTransfersForKeys(client, [...sends, ...legs]);
  });
}

/** The periodic topology refresh, which backfill runs every N windows. */
async function refreshTopology(): Promise<void> {
  await withTransaction(pool, async (client) => {
    await rebuildChannelPeers(client);
    await deriveUnresolvedTransfers(client);
  });
}

async function transfers(): Promise<TransferRow[]> {
  const { rows } = await pool.query<TransferRow>(
    'SELECT * FROM transfers ORDER BY src_chain, src_channel, sequence',
  );
  return rows;
}

async function servable(): Promise<TransferRow[]> {
  const { rows } = await pool.query<TransferRow>(
    'SELECT * FROM transfers WHERE result_type IS NOT NULL ORDER BY completed DESC',
  );
  return rows;
}

beforeEach(() => truncateAll(pool));
afterAll(() => pool.end());

describe('correlation', () => {
  it('joins a send and its acknowledgement into one servable transfer', async () => {
    await ingest(
      [makeSend('columbus-5', { sequence: '10' })],
      [
        makeLeg('osmosis-1', 'receive', { sequence: '10' }),
        makeLeg('columbus-5', 'acknowledge', { sequence: '10' }),
      ],
    );

    const rows = await servable();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      from_chain: 'columbus-5',
      to_chain: 'osmosis-1',
      result_type: 'acknowledged',
    });
    expect(rows[0]?.from_tx).toMatch(/^SEND/);
    expect(rows[0]?.to_tx).toMatch(/^LEG/);
    expect(rows[0]?.result_tx).toMatch(/^LEG/);
  });

  it('converges to the same row regardless of ingestion order', async () => {
    // Covers AE5: a receive leg written before its send.
    const send = makeSend('columbus-5', { sequence: '4211' });
    const recv = makeLeg('osmosis-1', 'receive', { sequence: '4211' });
    const ack = makeLeg('columbus-5', 'acknowledge', { sequence: '4211' });

    await ingest([], [recv]);
    expect(await servable()).toHaveLength(0); // no send yet, nothing to serve

    await ingest([send], []);
    await ingest([], [ack]);

    const forward = await transfers();

    await truncateAll(pool);
    await ingest([send], [recv, ack]);
    const reverse = await transfers();

    expect(forward).toEqual(reverse);
    expect(forward).toHaveLength(1);
    expect(forward[0]?.result_type).toBe('acknowledged');
  });

  it('records a timeout with its relayer and leaves the acknowledge column null', async () => {
    await ingest(
      [makeSend('columbus-5', { sequence: '77' })],
      [makeLeg('columbus-5', 'timeout', { sequence: '77', relayer: 'terra1timeout' })],
    );

    const rows = await servable();
    expect(rows[0]).toMatchObject({
      result_type: 'timedout',
      relayer_timeout: 'terra1timeout',
      relayer_acknowledge: null,
      relayer_receive: null,
    });
  });

  it('resolves to_chain for a timeout from channel topology learned elsewhere', async () => {
    // A timed-out packet never reaches the destination, so its chain has to
    // come from other traffic on the same channel pair.
    await ingest(
      [makeSend('columbus-5', { sequence: '1' })],
      [makeLeg('osmosis-1', 'receive', { sequence: '1' }), makeLeg('columbus-5', 'acknowledge', { sequence: '1' })],
    );
    await ingest(
      [makeSend('columbus-5', { sequence: '2' })],
      [makeLeg('columbus-5', 'timeout', { sequence: '2' })],
    );

    // Topology is not consulted per window, so the timeout resolves on the
    // next refresh rather than on the window that wrote it.
    await refreshTopology();

    const rows = await transfers();
    const timedOut = rows.find((r) => r.result_type === 'timedout');
    expect(timedOut?.to_chain).toBe('osmosis-1');
  });

  it('keeps an unmatched send out of the servable set but retains the row', async () => {
    // Covers AE4 / R12: a send whose counterparty falls outside the window.
    await ingest([makeSend('columbus-5', { sequence: '999', time: new Date('2025-08-01T00:00:00Z') })], []);

    expect(await servable()).toHaveLength(0);
    const { rows } = await pool.query('SELECT * FROM packet_sends');
    expect(rows).toHaveLength(1);
  });

  it('does not serve a transfer that has a receive but no terminal leg', async () => {
    await ingest(
      [makeSend('columbus-5', { sequence: '5' })],
      [makeLeg('osmosis-1', 'receive', { sequence: '5' })],
    );

    expect(await servable()).toHaveLength(0);
    expect(await transfers()).toHaveLength(1); // row exists, just not servable
  });

  it('carries amount and denom through from the send unmodified', async () => {
    await ingest(
      [makeSend('columbus-5', { sequence: '3', denom: 'transfer/channel-72/uluna', amount: '1234567890123456789' })],
      [makeLeg('columbus-5', 'acknowledge', { sequence: '3' })],
    );

    const rows = await servable();
    expect(rows[0]?.denom).toBe('transfer/channel-72/uluna');
    expect(rows[0]?.amount).toBe('1234567890123456789');
  });

  it('records different relayers for receive and acknowledge legs', async () => {
    await ingest(
      [makeSend('columbus-5', { sequence: '8' })],
      [
        makeLeg('osmosis-1', 'receive', { sequence: '8', relayer: 'osmo1alice' }),
        makeLeg('columbus-5', 'acknowledge', { sequence: '8', relayer: 'terra1bob' }),
      ],
    );

    expect((await servable())[0]).toMatchObject({
      relayer_receive: 'osmo1alice',
      relayer_acknowledge: 'terra1bob',
    });
  });

  it('sets completed from the terminal leg and initiated from the send', async () => {
    await ingest(
      [makeSend('columbus-5', { sequence: '12', time: new Date('2026-07-01T10:00:00Z') })],
      [makeLeg('columbus-5', 'acknowledge', { sequence: '12', time: new Date('2026-07-01T10:05:00Z') })],
    );

    const row = (await servable())[0];
    expect(row?.initiated?.toISOString()).toBe('2026-07-01T10:00:00.000Z');
    expect(row?.completed?.toISOString()).toBe('2026-07-01T10:05:00.000Z');
  });

  it('keeps distinct packets on the same channel separate', async () => {
    await ingest(
      [makeSend('columbus-5', { sequence: '1' }), makeSend('columbus-5', { sequence: '2' })],
      [
        makeLeg('columbus-5', 'acknowledge', { sequence: '1' }),
        makeLeg('columbus-5', 'timeout', { sequence: '2' }),
      ],
    );

    const rows = await transfers();
    expect(rows).toHaveLength(2);
    expect(rows.map((r) => r.result_type).sort()).toEqual(['acknowledged', 'timedout']);
  });

  it('batch derive produces what incremental derive produces', async () => {
    // Covers R10b: the two write paths must agree.
    const sends = [makeSend('columbus-5', { sequence: '20' }), makeSend('columbus-5', { sequence: '21' })];
    const legs = [
      makeLeg('osmosis-1', 'receive', { sequence: '20' }),
      makeLeg('columbus-5', 'acknowledge', { sequence: '20' }),
      makeLeg('columbus-5', 'timeout', { sequence: '21' }),
    ];

    await ingest(sends, legs);
    // The per-window path leaves topology-only fields for the periodic refresh,
    // so the paths are comparable once that has run -- not before.
    await refreshTopology();
    const incremental = await transfers();

    await pool.query('TRUNCATE transfers');
    await withTransaction(pool, async (client) => {
      await rebuildChannelPeers(client);
      await deriveAllTransfers(client);
    });
    const batch = await transfers();

    expect(batch).toEqual(incremental);
  });

  it('does not learn a peer from another chain pair sharing channel numbers', async () => {
    // Channel numbers are unique to their chain and not beyond it. Osmosis
    // channel-0 pairs with the Cosmos Hub's channel-141; Noble's own channel-0
    // pairs with an Axelar channel-141. Pairing on the channel columns alone
    // once made every Osmosis-to-Hub transfer claim Axelar as its destination.
    await ingest(
      [
        makeSend('osmosis-1', { sequence: '4597516', srcChannel: 'channel-0', dstChannel: 'channel-141' }),
        makeSend('noble-1', { sequence: '99', srcChannel: 'channel-0', dstChannel: 'channel-141' }),
      ],
      [
        makeLeg('osmosis-1', 'acknowledge', { sequence: '4597516', srcChannel: 'channel-0', dstChannel: 'channel-141' }),
        makeLeg('axelar-dojo-1', 'receive', { sequence: '99', srcChannel: 'channel-0', dstChannel: 'channel-141' }),
      ],
    );
    await refreshTopology();

    const { rows } = await pool.query<{ src_chain: string; dst_chain: string }>(
      'SELECT src_chain, dst_chain FROM channel_peers ORDER BY src_chain',
    );

    // Only Noble's pair is evidenced by a packet. The Hub is not indexed, so
    // Osmosis channel-0 has no peer at all -- which is the honest answer.
    expect(rows).toEqual([{ src_chain: 'noble-1', dst_chain: 'axelar-dojo-1' }]);

    const osmosis = (await transfers()).find((r) => r.from_chain === 'osmosis-1');
    expect(osmosis?.to_chain).toBeNull();
  });

  it('drops a peer mapping that later evidence contradicts', async () => {
    await ingest(
      [makeSend('columbus-5', { sequence: '60', srcChannel: 'channel-9' })],
      [makeLeg('osmosis-1', 'receive', { sequence: '60', srcChannel: 'channel-9' })],
    );
    await refreshTopology();
    expect((await pool.query('SELECT 1 FROM channel_peers')).rowCount).toBe(1);

    // The evidence goes away -- a re-derive that has not reached those heights
    // yet, say. A mapping nothing supports must not survive as a fact.
    await pool.query('TRUNCATE relay_legs');
    await refreshTopology();

    expect((await pool.query('SELECT 1 FROM channel_peers')).rowCount).toBe(0);
  });

  it('repairs a transfer left unresolved by topology that was not yet known', async () => {
    // A timeout on a channel nothing else has traversed yet: no receive leg
    // exists to name the destination, and channel_peers cannot supply it
    // either. Nothing will touch this packet's key again, so without the
    // repair pass the row would keep a null to_chain permanently.
    await ingest(
      [makeSend('columbus-5', { sequence: '50', srcChannel: 'channel-9' })],
      [makeLeg('columbus-5', 'timeout', { sequence: '50', srcChannel: 'channel-9' })],
    );
    expect((await transfers())[0]?.to_chain).toBeNull();

    // Later traffic on the same channel reveals where it goes.
    await ingest(
      [makeSend('columbus-5', { sequence: '51', srcChannel: 'channel-9' })],
      [makeLeg('osmosis-1', 'receive', { sequence: '51', srcChannel: 'channel-9' })],
    );
    await refreshTopology();

    const timedOut = (await transfers()).find((r) => r.result_type === 'timedout');
    expect(timedOut?.to_chain).toBe('osmosis-1');
  });
});

describe('idempotency', () => {
  it('re-ingesting the same batch changes nothing', async () => {
    const sends = [makeSend('columbus-5', { sequence: '30' })];
    const legs = [makeLeg('columbus-5', 'acknowledge', { sequence: '30' })];

    await ingest(sends, legs);
    const first = await transfers();
    const firstCounts = (await pool.query('SELECT * FROM daily_leg_counts')).rows;

    await ingest(sends, legs);

    expect(await transfers()).toEqual(first);
    expect((await pool.query('SELECT * FROM daily_leg_counts')).rows).toEqual(firstCounts);
    expect((await pool.query('SELECT COUNT(*) AS n FROM relay_legs')).rows[0].n).toBe('1');
  });

  it('does not inflate rollups when a height is replayed', async () => {
    const legs = [
      makeLeg('columbus-5', 'receive', { sequence: '40' }),
      makeLeg('columbus-5', 'receive', { sequence: '41' }),
    ];
    await ingest([], legs);
    await ingest([], legs);
    await ingest([], legs);

    const { rows } = await pool.query<{ leg_count: string }>('SELECT leg_count FROM daily_leg_counts');
    expect(rows).toHaveLength(1);
    expect(rows[0]?.leg_count).toBe('2');
  });
});

describe('rollups', () => {
  it('rebuild from scratch equals the incrementally maintained counts', async () => {
    await ingest(
      [],
      [
        makeLeg('columbus-5', 'receive', { sequence: '1', time: new Date('2026-07-01T00:00:00Z') }),
        makeLeg('columbus-5', 'receive', { sequence: '2', time: new Date('2026-07-01T23:59:59Z') }),
        makeLeg('columbus-5', 'acknowledge', { sequence: '3', time: new Date('2026-07-02T00:00:00Z') }),
        makeLeg('osmosis-1', 'timeout', { sequence: '4', time: new Date('2026-07-02T12:00:00Z') }),
      ],
    );

    const incremental = (
      await pool.query('SELECT * FROM daily_leg_counts ORDER BY day, chain_id, relayer, leg_type')
    ).rows;

    await withTransaction(pool, (client) => rebuildRollups(client));
    const rebuilt = (
      await pool.query('SELECT * FROM daily_leg_counts ORDER BY day, chain_id, relayer, leg_type')
    ).rows;

    expect(rebuilt).toEqual(incremental);
    expect(rebuilt).toHaveLength(3);
  });

  it('buckets by UTC day, matching the dashboard column labels', async () => {
    // Late-evening UTC lands on that same UTC day, not the next local one.
    await ingest([], [makeLeg('columbus-5', 'receive', { sequence: '1', time: new Date('2026-07-01T23:30:00Z') })]);
    const { rows } = await pool.query<{ day: string }>('SELECT day FROM daily_leg_counts');
    expect(rows[0]?.day).toBe('2026-07-01');
  });

  it('returns day as a string so no timezone shift can occur on read', async () => {
    await ingest([], [makeLeg('columbus-5', 'receive', { sequence: '2', time: new Date('2026-07-01T00:30:00Z') })]);
    const { rows } = await pool.query<{ day: unknown }>('SELECT day FROM daily_leg_counts');
    expect(typeof rows[0]?.day).toBe('string');
  });
});
