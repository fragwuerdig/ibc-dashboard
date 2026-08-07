import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { decodeTx } from '../../src/decode/events.js';
import { txSchema, type RpcTx } from '../../src/rpc/schemas.js';

const FIXTURES = join(import.meta.dirname, '..', 'fixtures');

function fixture(name: string): RpcTx {
  return txSchema.parse(JSON.parse(readFileSync(join(FIXTURES, `${name}.json`), 'utf8')));
}

const RELAYER = 'terra1hfhr4uup3n8wca6ksl2fs07w4hmx3qytaqyvj4';

describe('decodeTx against recorded node responses', () => {
  it('decodes a single receive into one leg', () => {
    const { legs, sends } = decodeTx('columbus-5', fixture('columbus-5.recv.single'));

    expect(legs).toHaveLength(1);
    expect(legs[0]).toMatchObject({
      chainId: 'columbus-5',
      legType: 'receive',
      sequence: '575799',
      srcPort: 'transfer',
      srcChannel: 'channel-72',
      dstPort: 'transfer',
      dstChannel: 'channel-1',
      msgIndex: 1,
      relayer: RELAYER,
    });
    // The receive triggered no onward transfer.
    expect(sends).toHaveLength(0);
  });

  it('attributes the relayer to the message signer, not the token recipient', () => {
    // msg_index 1 carries two message events: the signer (with `action`) and
    // the recipient terra1kq2rzz... (without). The signer must win.
    const { legs } = decodeTx('columbus-5', fixture('columbus-5.recv.single'));
    expect(legs[0]?.relayer).toBe(RELAYER);
    expect(legs[0]?.relayer).not.toMatch(/^terra1kq2rzz/);
  });

  it('decodes an acknowledgement on the source chain', () => {
    const { legs } = decodeTx('columbus-5', fixture('columbus-5.ack.single'));

    expect(legs).toHaveLength(1);
    expect(legs[0]).toMatchObject({
      legType: 'acknowledge',
      sequence: '384319',
      srcChannel: 'channel-1',
      dstChannel: 'channel-72',
      relayer: RELAYER,
    });
  });

  it('decodes a timeout', () => {
    const { legs } = decodeTx('columbus-5', fixture('columbus-5.timeout.single'));
    expect(legs).toHaveLength(1);
    expect(legs[0]?.legType).toBe('timeout');
  });

  it('yields one leg per packet in a batched relay, and none for the client update', () => {
    const { legs } = decodeTx('columbus-5', fixture('columbus-5.timeout.batched'));

    expect(legs).toHaveLength(2);
    expect(legs.map((l) => l.sequence)).toEqual(['384180', '384181']);
    expect(new Set(legs.map((l) => l.msgIndex))).toEqual(new Set([1, 2]));
    expect(legs.every((l) => l.legType === 'timeout')).toBe(true);
    // MsgUpdateClient sits at msg_index 0 and must produce nothing.
    expect(legs.some((l) => l.msgIndex === 0)).toBe(false);
  });

  it('resolves the relayer without a fee_payer attribute', () => {
    // Osmosis emits no `tx` fee_payer, so the signer must come from `message`.
    const { legs } = decodeTx('osmosis-1', fixture('osmosis-1.ack.batched'));

    expect(legs).toHaveLength(2);
    expect(legs.every((l) => l.relayer === 'osmo1p7d8mnjttcszv34pk2a5yyug3474mhff4twwa6')).toBe(true);
    expect(legs.map((l) => l.sequence)).toEqual(['4596760', '4596761']);
  });

  it('decodes a send with denom and amount from the packet payload', () => {
    // Terra Classic emits no packet_data, only packet_data_hex.
    const { sends, legs } = decodeTx('columbus-5', fixture('columbus-5.send.single'));

    expect(legs).toHaveLength(0);
    expect(sends).toHaveLength(1);
    expect(sends[0]).toMatchObject({
      chainId: 'columbus-5',
      sequence: '384319',
      srcChannel: 'channel-1',
      dstChannel: 'channel-72',
    });
    expect(sends[0]?.denom).toBeTruthy();
    expect(sends[0]?.amount).toMatch(/^\d+$/);
  });

  it('decodes a send on a chain that emits plain packet_data', () => {
    const { sends } = decodeTx('osmosis-1', fixture('osmosis-1.send.single'));
    expect(sends).toHaveLength(1);
    expect(sends[0]?.denom).toBe('transfer/channel-106313/ulume');
    expect(sends[0]?.amount).toBe('261000000');
    expect(sends[0]?.sender).toBe('osmo1df3rwtcmyfqank87az7k38dw5mz2glgjtq98p4');
  });

  it('decodes every recorded fixture without throwing', () => {
    const names = [
      'columbus-5', 'osmosis-1', 'axelar-dojo-1', 'noble-1',
    ].flatMap((chain) => ['recv.single', 'ack.single', 'timeout.single', 'send.single'].map((k) => `${chain}.${k}`));

    for (const name of names) {
      const tx = fixture(name);
      const chain = name.split('.')[0]!;
      expect(() => decodeTx(chain, tx)).not.toThrow();
    }
  });

  it('records the raw event so correlation can be re-derived', () => {
    const { legs } = decodeTx('columbus-5', fixture('columbus-5.recv.single'));
    expect(legs[0]?.raw).toMatchObject({ type: 'recv_packet' });
  });
});

describe('decodeTx edge cases', () => {
  const baseTx = (events: unknown[], code = 0): RpcTx =>
    txSchema.parse({ hash: 'ABC', height: '100', tx_result: { code, events } });

  const attrs = (record: Record<string, string>) =>
    Object.entries(record).map(([key, value]) => ({ key, value }));

  it('produces nothing for a failed transaction', () => {
    const tx = baseTx(
      [
        { type: 'message', attributes: attrs({ msg_index: '0', action: '/ibc.core.channel.v1.MsgRecvPacket', sender: 'terra1x' }) },
        { type: 'recv_packet', attributes: attrs({ msg_index: '0', packet_sequence: '1', packet_src_port: 'transfer', packet_src_channel: 'channel-1', packet_dst_port: 'transfer', packet_dst_channel: 'channel-2' }) },
      ],
      11,
    );
    expect(decodeTx('columbus-5', tx)).toEqual({
      legs: [],
      sends: [],
      fee: null,
      senderFee: null,
    });
  });

  it('skips a packet event missing its channel identifiers', () => {
    const tx = baseTx([
      { type: 'recv_packet', attributes: attrs({ msg_index: '0', packet_sequence: '1' }) },
    ]);
    expect(decodeTx('columbus-5', tx).legs).toHaveLength(0);
  });

  it('skips a leg with no resolvable signer rather than inventing one', () => {
    const tx = baseTx([
      { type: 'recv_packet', attributes: attrs({ msg_index: '0', packet_sequence: '1', packet_src_port: 'transfer', packet_src_channel: 'channel-1', packet_dst_port: 'transfer', packet_dst_channel: 'channel-2' }) },
    ]);
    expect(decodeTx('columbus-5', tx).legs).toHaveLength(0);
  });

  it('falls back to fee_payer when no signing message event exists', () => {
    const tx = baseTx([
      { type: 'tx', attributes: attrs({ fee_payer: 'terra1payer' }) },
      { type: 'recv_packet', attributes: attrs({ msg_index: '0', packet_sequence: '1', packet_src_port: 'transfer', packet_src_channel: 'channel-1', packet_dst_port: 'transfer', packet_dst_channel: 'channel-2' }) },
    ]);
    expect(decodeTx('columbus-5', tx).legs[0]?.relayer).toBe('terra1payer');
  });

  it('assigns distinct msg indices when the chain omits msg_index', () => {
    const packet = (seq: string) => ({
      type: 'recv_packet',
      attributes: attrs({ packet_sequence: seq, packet_src_port: 'transfer', packet_src_channel: 'channel-1', packet_dst_port: 'transfer', packet_dst_channel: 'channel-2' }),
    });
    const tx = baseTx([{ type: 'tx', attributes: attrs({ fee_payer: 'terra1payer' }) }, packet('1'), packet('2')]);

    const { legs } = decodeTx('columbus-5', tx);
    expect(legs).toHaveLength(2);
    expect(new Set(legs.map((l) => l.msgIndex)).size).toBe(2);
  });

  it('ignores a send carrying a non-transfer packet', () => {
    const payload = Buffer.from(JSON.stringify({ type: 'TYPE_EXECUTE_TX' })).toString('hex');
    const tx = baseTx([
      { type: 'send_packet', attributes: attrs({ msg_index: '0', packet_sequence: '1', packet_src_port: 'icahost', packet_src_channel: 'channel-1', packet_dst_port: 'icahost', packet_dst_channel: 'channel-2', packet_data_hex: payload }) },
    ]);
    expect(decodeTx('columbus-5', tx).sends).toHaveLength(0);
  });

  it('rejects a non-numeric sequence', () => {
    const tx = baseTx([
      { type: 'tx', attributes: attrs({ fee_payer: 'terra1payer' }) },
      { type: 'recv_packet', attributes: attrs({ msg_index: '0', packet_sequence: 'abc', packet_src_port: 'transfer', packet_src_channel: 'channel-1', packet_dst_port: 'transfer', packet_dst_channel: 'channel-2' }) },
    ]);
    expect(decodeTx('columbus-5', tx).legs).toHaveLength(0);
  });
});
