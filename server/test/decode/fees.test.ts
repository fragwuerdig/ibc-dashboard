import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { decodeTx, parseCoins } from '../../src/decode/events.js';
import { txSchema, type RpcTx } from '../../src/rpc/schemas.js';

const FIXTURES = join(import.meta.dirname, '..', 'fixtures');

function fixture(name: string): RpcTx {
  return txSchema.parse(JSON.parse(readFileSync(join(FIXTURES, `${name}.json`), 'utf8')));
}

describe('fee decoding against recorded node responses', () => {
  it('reads the fee, payer, and gas from a single-leg acknowledgement', () => {
    const { fee } = decodeTx('axelar-dojo-1', fixture('axelar-dojo-1.ack.single'));

    expect(fee).toMatchObject({
      chainId: 'axelar-dojo-1',
      payer: 'axelar1t6tveyjtmcf54p56yrd9x48vecu94fyfkmpnm2',
      coins: [{ denom: 'uaxl', amount: '1742' }],
    });
    expect(fee?.gasWanted).toBeGreaterThan(0);
    expect(fee?.gasUsed).toBeGreaterThan(0);
  });

  it('records one fee for a batched relay carrying several legs', () => {
    // The whole reason fees live at transaction grain: this transaction
    // acknowledges two packets under a single 50432uosmo fee.
    const { legs, fee } = decodeTx('osmosis-1', fixture('osmosis-1.ack.batched'));

    expect(legs).toHaveLength(2);
    expect(fee?.coins).toEqual([{ denom: 'uosmo', amount: '50432' }]);
  });

  it('resolves the payer from acc_seq when the chain emits no fee_payer', () => {
    const { fee } = decodeTx('osmosis-1', fixture('osmosis-1.ack.batched'));
    expect(fee?.payer).toBe('osmo1p7d8mnjttcszv34pk2a5yyug3474mhff4twwa6');
  });

  it('keeps a transaction whose fee attribute is an empty string', () => {
    // Noble emits `fee` as '' on some transactions. Dropping it would lose a
    // relay that genuinely happened, so it records as zero coins.
    const { legs, fee } = decodeTx('noble-1', fixture('noble-1.ack.single'));

    expect(legs.length).toBeGreaterThan(0);
    expect(fee).not.toBeNull();
    expect(fee?.coins).toEqual([]);
  });

  it('keeps an explicit zero fee with its denomination', () => {
    const { fee } = decodeTx('noble-1', fixture('noble-1.recv.single'));
    expect(fee?.coins).toEqual([{ denom: 'uusdc', amount: '0' }]);
  });

  it('reads the Terra Classic fee', () => {
    const { fee } = decodeTx('columbus-5', fixture('columbus-5.recv.single'));
    expect(fee?.coins).toEqual([{ denom: 'uluna', amount: '19617108' }]);
    expect(fee?.payer).toBe('terra1hfhr4uup3n8wca6ksl2fs07w4hmx3qytaqyvj4');
  });

  it('produces no fee for a user-initiated transfer', () => {
    // A send is the sender paying to start a transfer. Counting it would
    // attribute a user's cost to the relayer.
    const { legs, sends, fee } = decodeTx('columbus-5', fixture('columbus-5.send.single'));

    expect(legs).toHaveLength(0);
    expect(sends).toHaveLength(1);
    expect(fee).toBeNull();
  });

  it('produces no fee for any recorded send fixture', () => {
    for (const chain of ['columbus-5', 'osmosis-1', 'axelar-dojo-1', 'noble-1']) {
      const { fee } = decodeTx(chain, fixture(`${chain}.send.single`));
      expect(fee, `${chain} send should not count as relayer spend`).toBeNull();
    }
  });

  it('produces a fee for every recorded relay fixture', () => {
    const names = ['columbus-5', 'osmosis-1', 'axelar-dojo-1', 'noble-1'].flatMap((chain) =>
      ['recv.single', 'ack.single', 'timeout.single'].map((kind) => `${chain}.${kind}`),
    );

    for (const name of names) {
      const chain = name.split('.')[0]!;
      const { fee } = decodeTx(chain, fixture(name));
      expect(fee, `${name} should be counted as relayer spend`).not.toBeNull();
      expect(fee?.payer).toBeTruthy();
    }
  });
});

describe('sender fee decoding', () => {
  it('reads the fee the sender paid to start a transfer', () => {
    const { sends, fee, senderFee } = decodeTx('columbus-5', fixture('columbus-5.send.single'));

    expect(sends).toHaveLength(1);
    expect(fee).toBeNull();
    expect(senderFee).not.toBeNull();
    expect(senderFee?.chainId).toBe('columbus-5');
    expect(senderFee?.txHash).toBe(fixture('columbus-5.send.single').hash);
    expect(senderFee?.payer).toBeTruthy();
    expect(senderFee?.coins.length).toBeGreaterThan(0);
  });

  it('reads a sender fee for every recorded send fixture', () => {
    for (const chain of ['columbus-5', 'osmosis-1', 'axelar-dojo-1', 'noble-1']) {
      const { senderFee } = decodeTx(chain, fixture(`${chain}.send.single`));
      expect(senderFee, `${chain} send should be counted as user spend`).not.toBeNull();
      expect(senderFee?.payer).toBeTruthy();
    }
  });

  it('produces no sender fee for a relay transaction', () => {
    const names = ['recv.single', 'ack.single', 'timeout.single'].map((k) => `columbus-5.${k}`);
    for (const name of names) {
      const { senderFee } = decodeTx('columbus-5', fixture(name));
      expect(senderFee, `${name} is relayer spend, not user spend`).toBeNull();
    }
  });

  it('produces no sender fee for a batched relay', () => {
    expect(decodeTx('osmosis-1', fixture('osmosis-1.ack.batched')).senderFee).toBeNull();
  });
});

describe('fee decoding edge cases', () => {
  const baseTx = (events: unknown[], code = 0, gas?: { wanted: string; used: string }): RpcTx =>
    txSchema.parse({
      hash: 'ABC',
      height: '100',
      tx_result: { code, events, gas_wanted: gas?.wanted, gas_used: gas?.used },
    });

  const attrs = (record: Record<string, string>) =>
    Object.entries(record).map(([key, value]) => ({ key, value }));

  const recvPacket = {
    type: 'recv_packet',
    attributes: attrs({
      msg_index: '0',
      packet_sequence: '1',
      packet_src_port: 'transfer',
      packet_src_channel: 'channel-1',
      packet_dst_port: 'transfer',
      packet_dst_channel: 'channel-2',
    }),
  };

  it('counts a transaction carrying only a client update', () => {
    const tx = baseTx([
      { type: 'tx', attributes: attrs({ fee: '250uosmo', fee_payer: 'osmo1relayer' }) },
      { type: 'message', attributes: attrs({ action: '/ibc.core.client.v1.MsgUpdateClient' }) },
    ]);

    const { legs, fee } = decodeTx('osmosis-1', tx);
    expect(legs).toHaveLength(0);
    expect(fee?.coins).toEqual([{ denom: 'uosmo', amount: '250' }]);
  });

  it('counts a client update recognised by its own event type', () => {
    const tx = baseTx([
      { type: 'tx', attributes: attrs({ fee: '250uosmo', acc_seq: 'osmo1relayer/7' }) },
      { type: 'update_client', attributes: attrs({ client_id: '07-tendermint-1' }) },
    ]);
    expect(decodeTx('osmosis-1', tx).fee?.payer).toBe('osmo1relayer');
  });

  it('produces no fee for a failed transaction', () => {
    const tx = baseTx(
      [
        { type: 'tx', attributes: attrs({ fee: '250uosmo', fee_payer: 'osmo1relayer' }) },
        { type: 'message', attributes: attrs({ action: '/ibc.core.client.v1.MsgUpdateClient' }) },
      ],
      11,
    );
    expect(decodeTx('osmosis-1', tx).fee).toBeNull();
  });

  it('produces no fee when no payer can be resolved', () => {
    const tx = baseTx([{ type: 'tx', attributes: attrs({ fee: '250uosmo' }) }, recvPacket]);
    expect(decodeTx('osmosis-1', tx).fee).toBeNull();
  });

  it('prefers fee_payer over acc_seq when both are present', () => {
    const tx = baseTx([
      { type: 'tx', attributes: attrs({ fee: '1uosmo', fee_payer: 'osmo1payer', acc_seq: 'osmo1other/3' }) },
      { type: 'update_client', attributes: attrs({ client_id: '07-tendermint-1' }) },
    ]);
    expect(decodeTx('osmosis-1', tx).fee?.payer).toBe('osmo1payer');
  });

  it('records gas as null when the node omits it', () => {
    const tx = baseTx([
      { type: 'tx', attributes: attrs({ fee: '1uosmo', fee_payer: 'osmo1payer' }) },
      { type: 'update_client', attributes: attrs({ client_id: '07-tendermint-1' }) },
    ]);
    const { fee } = decodeTx('osmosis-1', tx);
    expect(fee?.gasWanted).toBeNull();
    expect(fee?.gasUsed).toBeNull();
  });

  const sendPacket = {
    type: 'send_packet',
    attributes: attrs({
      msg_index: '0',
      packet_sequence: '1',
      packet_src_port: 'transfer',
      packet_src_channel: 'channel-1',
      packet_dst_port: 'transfer',
      packet_dst_channel: 'channel-2',
      packet_data: JSON.stringify({
        denom: 'uluna',
        amount: '1000',
        sender: 'terra1sender',
        receiver: 'osmo1receiver',
      }),
    }),
  };

  it('counts a transfer that also relays as relayer spend, not user spend', () => {
    // A relayer clearing its own packet in the same transaction it sends one.
    // Recording both would charge the same fee twice, once to each side.
    const tx = baseTx([
      { type: 'tx', attributes: attrs({ fee: '250uosmo', fee_payer: 'osmo1relayer' }) },
      recvPacket,
      sendPacket,
    ]);

    const { fee, senderFee } = decodeTx('osmosis-1', tx);
    expect(fee?.coins).toEqual([{ denom: 'uosmo', amount: '250' }]);
    expect(senderFee).toBeNull();
  });

  it('counts a transfer alongside a client update as relayer spend', () => {
    const tx = baseTx([
      { type: 'tx', attributes: attrs({ fee: '250uosmo', fee_payer: 'osmo1relayer' }) },
      { type: 'update_client', attributes: attrs({ client_id: '07-tendermint-1' }) },
      sendPacket,
    ]);

    const { fee, senderFee } = decodeTx('osmosis-1', tx);
    expect(fee).not.toBeNull();
    expect(senderFee).toBeNull();
  });

  it('keeps a sender fee whose fee attribute is an empty string', () => {
    const tx = baseTx([
      { type: 'tx', attributes: attrs({ fee: '', fee_payer: 'osmo1sender' }) },
      sendPacket,
    ]);
    expect(decodeTx('osmosis-1', tx).senderFee?.coins).toEqual([]);
  });

  it('produces no sender fee for a failed transfer', () => {
    const tx = baseTx(
      [{ type: 'tx', attributes: attrs({ fee: '250uosmo', fee_payer: 'osmo1sender' }) }, sendPacket],
      11,
    );
    expect(decodeTx('osmosis-1', tx).senderFee).toBeNull();
  });

  it('produces no sender fee when no payer can be resolved', () => {
    const tx = baseTx([{ type: 'tx', attributes: attrs({ fee: '250uosmo' }) }, sendPacket]);
    expect(decodeTx('osmosis-1', tx).senderFee).toBeNull();
  });

  it('records gas when the node reports it', () => {
    const tx = baseTx(
      [
        { type: 'tx', attributes: attrs({ fee: '1uosmo', fee_payer: 'osmo1payer' }) },
        { type: 'update_client', attributes: attrs({ client_id: '07-tendermint-1' }) },
      ],
      0,
      { wanted: '922638', used: '468748' },
    );
    const { fee } = decodeTx('osmosis-1', tx);
    expect(fee?.gasWanted).toBe(922638);
    expect(fee?.gasUsed).toBe(468748);
  });
});

describe('parseCoins', () => {
  it('parses a single coin', () => {
    expect(parseCoins('1742uaxl')).toEqual([{ denom: 'uaxl', amount: '1742' }]);
  });

  it('parses a multi-coin fee', () => {
    expect(parseCoins('1000uatom,500uosmo')).toEqual([
      { denom: 'uatom', amount: '1000' },
      { denom: 'uosmo', amount: '500' },
    ]);
  });

  it('parses an empty fee as no coins', () => {
    expect(parseCoins('')).toEqual([]);
  });

  it('keeps a zero amount rather than discarding the coin', () => {
    expect(parseCoins('0uusdc')).toEqual([{ denom: 'uusdc', amount: '0' }]);
  });

  it('handles denominations that are not u-prefixed symbols', () => {
    expect(parseCoins('5342517534470000weth-wei')).toEqual([
      { denom: 'weth-wei', amount: '5342517534470000' },
    ]);
    expect(parseCoins('12ibc/BF5407992C9FDF7CE85F88097FB3BEDD3713')).toEqual([
      { denom: 'ibc/BF5407992C9FDF7CE85F88097FB3BEDD3713', amount: '12' },
    ]);
  });

  it('preserves amounts beyond the safe integer range as strings', () => {
    expect(parseCoins('45463137186441683964uluna')).toEqual([
      { denom: 'uluna', amount: '45463137186441683964' },
    ]);
  });

  it('ignores a malformed segment rather than throwing', () => {
    expect(parseCoins('notacoin')).toEqual([]);
  });
});
