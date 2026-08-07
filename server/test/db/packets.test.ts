import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { insertFees } from '../../src/db/fees.js';
import { insertLegs, insertSends } from '../../src/db/legs.js';
import { readPacketCycle, type PacketHop } from '../../src/db/packets.js';
import { withTransaction, type DbPool } from '../../src/db/pool.js';
import { rebuildChannelPeers } from '../../src/db/transfers.js';
import { insertTransferFees } from '../../src/db/transferFees.js';
import { makeFee, makeLeg, makeSend, setupDb, truncateAll } from './helpers.js';

const pool: DbPool = await setupDb();

beforeEach(async () => {
  await truncateAll(pool);
});

afterAll(async () => {
  await pool.end();
});

const write = (fn: Parameters<typeof withTransaction<void>>[1]) => withTransaction(pool, fn);

const hop = (hops: PacketHop[], kind: PacketHop['kind']) => hops.find((h) => h.kind === kind)!;

/**
 * An acknowledged Terra Classic to Osmosis transfer, with the fee each side
 * paid: the sender on columbus-5, the relayer on both chains.
 */
async function acknowledgedPacket() {
  const send = makeSend('columbus-5', { sequence: '428' });
  const receive = makeLeg('osmosis-1', 'receive', { sequence: '428', relayer: 'osmo1relayer' });
  const ack = makeLeg('columbus-5', 'acknowledge', { sequence: '428', relayer: 'terra1relayer' });

  await write(async (client) => {
    await insertSends(client, [send]);
    await insertLegs(client, [receive, ack]);
    await insertTransferFees(client, [
      makeFee('columbus-5', {
        txHash: send.txHash,
        payer: 'terra1sender',
        coins: [{ denom: 'uluna', amount: '4500000' }],
      }),
    ]);
    await insertFees(client, [
      makeFee('osmosis-1', {
        txHash: receive.txHash,
        payer: 'osmo1relayer',
        coins: [{ denom: 'uosmo', amount: '2000' }],
      }),
      makeFee('columbus-5', {
        txHash: ack.txHash,
        payer: 'terra1relayer',
        coins: [{ denom: 'uluna', amount: '410000' }],
      }),
    ]);
    await rebuildChannelPeers(client);
  });

  return { send, receive, ack };
}

describe('readPacketCycle', () => {
  it('assembles a full cycle from the source end', async () => {
    const { send, receive, ack } = await acknowledgedPacket();

    const cycle = (await readPacketCycle(pool, 'columbus-5', 'channel-1', '428'))!;

    expect(cycle.result).toBe('acknowledged');
    expect(cycle.srcChain).toBe('columbus-5');
    expect(cycle.dstChain).toBe('osmosis-1');
    expect(cycle.sequence).toBe('428');
    expect(cycle.amount).toBe('1000000');
    expect(cycle.denom).toBe('uluna');
    expect(cycle.hops.map((h) => h.kind)).toEqual(['transfer', 'receive', 'acknowledge']);
    expect(cycle.hops.every((h) => h.state === 'present')).toBe(true);
    expect(hop(cycle.hops, 'transfer')).toMatchObject({
      chainId: 'columbus-5',
      txHash: send.txHash,
      signer: 'terra1sender',
      fee: [{ denom: 'uluna', amount: '4500000' }],
      channel: 'channel-1',
    });
    expect(hop(cycle.hops, 'receive')).toMatchObject({
      chainId: 'osmosis-1',
      txHash: receive.txHash,
      signer: 'osmo1relayer',
      fee: [{ denom: 'uosmo', amount: '2000' }],
      channel: 'channel-72',
    });
    expect(hop(cycle.hops, 'acknowledge')).toMatchObject({
      chainId: 'columbus-5',
      txHash: ack.txHash,
      signer: 'terra1relayer',
      fee: [{ denom: 'uluna', amount: '410000' }],
    });
  });

  it('returns the same cycle keyed from the destination end', async () => {
    await acknowledgedPacket();

    const fromSource = await readPacketCycle(pool, 'columbus-5', 'channel-1', '428');
    const fromDestination = await readPacketCycle(pool, 'osmosis-1', 'channel-72', '428');

    expect(fromDestination).toEqual(fromSource);
  });

  it('draws the transfer fee from transfer_txs and relay fees from relay_txs', async () => {
    // The separation is the point: neither hop may read the other's table.
    await acknowledgedPacket();
    const cycle = (await readPacketCycle(pool, 'columbus-5', 'channel-1', '428'))!;

    expect(hop(cycle.hops, 'transfer').fee).toEqual([{ denom: 'uluna', amount: '4500000' }]);
    expect(hop(cycle.hops, 'acknowledge').fee).toEqual([{ denom: 'uluna', amount: '410000' }]);
  });

  it('marks the acknowledge hop pending while a packet is in flight', async () => {
    await write(async (client) => {
      await insertSends(client, [makeSend('columbus-5', { sequence: '9' })]);
      await insertLegs(client, [makeLeg('osmosis-1', 'receive', { sequence: '9' })]);
    });

    const cycle = (await readPacketCycle(pool, 'columbus-5', 'channel-1', '9'))!;

    expect(cycle.result).toBe('in_flight');
    expect(hop(cycle.hops, 'transfer').state).toBe('present');
    expect(hop(cycle.hops, 'receive').state).toBe('present');
    expect(hop(cycle.hops, 'acknowledge')).toMatchObject({
      state: 'pending',
      chainId: 'columbus-5',
      txHash: null,
      fee: null,
    });
  });

  it('marks the receive hop not applicable on a timed-out packet', async () => {
    await write(async (client) => {
      await insertSends(client, [makeSend('columbus-5', { sequence: '11' })]);
      await insertLegs(client, [
        makeLeg('columbus-5', 'timeout', { sequence: '11', relayer: 'terra1relayer' }),
      ]);
    });

    const cycle = (await readPacketCycle(pool, 'columbus-5', 'channel-1', '11'))!;

    expect(cycle.result).toBe('timedout');
    expect(cycle.hops.map((h) => h.kind)).toEqual(['transfer', 'receive', 'timeout']);
    expect(hop(cycle.hops, 'receive').state).toBe('not_applicable');
    expect(hop(cycle.hops, 'receive').reason).toMatch(/timed out/);
    expect(hop(cycle.hops, 'timeout')).toMatchObject({
      state: 'present',
      chainId: 'columbus-5',
      signer: 'terra1relayer',
    });
  });

  it('marks the transfer not indexed when only a receive leg is known', async () => {
    // A packet from a chain this dashboard does not index: the receive is all
    // there is, and channel_peers has never seen the other direction.
    await write((client) =>
      insertLegs(client, [
        makeLeg('noble-1', 'receive', {
          sequence: '77',
          srcChannel: 'channel-750',
          dstChannel: 'channel-4',
          relayer: 'noble1relayer',
        }),
      ]).then(() => undefined),
    );

    const cycle = (await readPacketCycle(pool, 'noble-1', 'channel-4', '77'))!;

    expect(cycle.srcChain).toBeNull();
    expect(cycle.amount).toBeNull();
    expect(hop(cycle.hops, 'receive').state).toBe('present');
    expect(hop(cycle.hops, 'transfer')).toMatchObject({
      state: 'not_indexed',
      chainId: null,
      signer: null,
      fee: null,
    });
    expect(hop(cycle.hops, 'transfer').reason).toMatch(/outside the chains/);
  });

  it('names the source chain from topology when only a receive leg is known', async () => {
    // Same shape as above, except traffic has been seen in this direction
    // before, so channel_peers can name the chain the packet came from.
    await acknowledgedPacket();
    await write((client) =>
      insertLegs(client, [makeLeg('osmosis-1', 'receive', { sequence: '999' })]).then(
        () => undefined,
      ),
    );

    const cycle = (await readPacketCycle(pool, 'osmosis-1', 'channel-72', '999'))!;

    expect(cycle.srcChain).toBe('columbus-5');
    expect(hop(cycle.hops, 'transfer')).toMatchObject({
      state: 'not_indexed',
      chainId: 'columbus-5',
    });
    expect(hop(cycle.hops, 'transfer').reason).toMatch(/No transfer indexed/);
  });

  it('returns a hop with a null fee when the transaction predates fee capture', async () => {
    // Not the same as a zero fee, and the hop must survive either way.
    await write(async (client) => {
      await insertSends(client, [makeSend('columbus-5', { sequence: '5' })]);
      await insertLegs(client, [makeLeg('osmosis-1', 'receive', { sequence: '5' })]);
    });

    const cycle = (await readPacketCycle(pool, 'columbus-5', 'channel-1', '5'))!;

    expect(hop(cycle.hops, 'transfer').state).toBe('present');
    expect(hop(cycle.hops, 'transfer').fee).toBeNull();
    expect(hop(cycle.hops, 'receive').fee).toBeNull();
  });

  it('does not call a receive pending on an acknowledged packet', async () => {
    // The acknowledgement is written on the source chain in response to what
    // the destination did, so it cannot exist without a receive. Reporting the
    // receive as still coming contradicts the packet's own status.
    await write(async (client) => {
      await insertSends(client, [makeSend('columbus-5', { sequence: '31' })]);
      await insertLegs(client, [
        makeLeg('columbus-5', 'acknowledge', { sequence: '31', relayer: 'terra1relayer' }),
      ]);
    });

    const cycle = (await readPacketCycle(pool, 'columbus-5', 'channel-1', '31'))!;

    expect(cycle.result).toBe('acknowledged');
    expect(hop(cycle.hops, 'receive').state).toBe('not_indexed');
    expect(hop(cycle.hops, 'receive').reason).not.toMatch(/waiting/i);
  });

  it('does not read another chain pair sharing the same channel numbers', async () => {
    // Channel numbers are unique to a chain and not beyond it. Osmosis
    // channel-0 pairs with the Cosmos Hub's channel-141, and an unrelated
    // chain can pair its own channel-0 with an Axelar channel-141. Matching on
    // the channel columns alone reported the wrong destination for a transfer
    // whose real destination is not indexed at all.
    await write(async (client) => {
      await insertSends(client, [
        makeSend('osmosis-1', {
          sequence: '4597516',
          srcChannel: 'channel-0',
          dstChannel: 'channel-141',
        }),
      ]);
      await insertLegs(client, [
        makeLeg('osmosis-1', 'acknowledge', {
          sequence: '4597516',
          srcChannel: 'channel-0',
          dstChannel: 'channel-141',
        }),
        // The decoy: a different pair that happens to use the same numbers.
        makeLeg('axelar-dojo-1', 'receive', {
          sequence: '99',
          srcChannel: 'channel-0',
          dstChannel: 'channel-141',
        }),
      ]);
      await insertSends(client, [
        makeSend('noble-1', { sequence: '99', srcChannel: 'channel-0', dstChannel: 'channel-141' }),
      ]);
      await rebuildChannelPeers(client);
    });

    const cycle = (await readPacketCycle(pool, 'osmosis-1', 'channel-0', '4597516'))!;

    expect(cycle.srcChain).toBe('osmosis-1');
    // The Cosmos Hub is not indexed, so the honest answer is that we do not
    // know -- not the chain that happens to share the channel numbers.
    expect(cycle.dstChain).toBeNull();
    expect(hop(cycle.hops, 'receive').chainId).toBeNull();
  });

  it('resolves the source chain from the correct pair when seen from the destination', async () => {
    await write(async (client) => {
      await insertSends(client, [
        makeSend('noble-1', { sequence: '99', srcChannel: 'channel-0', dstChannel: 'channel-141' }),
      ]);
      await insertLegs(client, [
        makeLeg('axelar-dojo-1', 'receive', {
          sequence: '99',
          srcChannel: 'channel-0',
          dstChannel: 'channel-141',
        }),
        makeLeg('osmosis-1', 'acknowledge', {
          sequence: '4597516',
          srcChannel: 'channel-0',
          dstChannel: 'channel-141',
        }),
      ]);
      await rebuildChannelPeers(client);
    });

    const cycle = (await readPacketCycle(pool, 'axelar-dojo-1', 'channel-141', '99'))!;

    expect(cycle.srcChain).toBe('noble-1');
    expect(cycle.dstChain).toBe('axelar-dojo-1');
  });

  it('returns null for a packet with no send and no leg', async () => {
    expect(await readPacketCycle(pool, 'columbus-5', 'channel-1', '1')).toBeNull();
  });

  it('does not confuse packets that share a sequence on different channels', async () => {
    await write(async (client) => {
      await insertSends(client, [
        makeSend('columbus-5', { sequence: '3', srcChannel: 'channel-1' }),
        makeSend('columbus-5', { sequence: '3', srcChannel: 'channel-2', dstChannel: 'channel-9' }),
      ]);
    });

    const first = (await readPacketCycle(pool, 'columbus-5', 'channel-1', '3'))!;
    const second = (await readPacketCycle(pool, 'columbus-5', 'channel-2', '3'))!;

    expect(first.dstChannel).toBe('channel-72');
    expect(second.dstChannel).toBe('channel-9');
  });
});
