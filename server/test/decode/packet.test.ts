import { describe, expect, it } from 'vitest';
import { decodePacketData, hexToUtf8, readTokenPayload } from '../../src/decode/packet.js';

const V1 = {
  denom: 'transfer/channel-72/uluna',
  amount: '3472072181',
  sender: 'osmo1m8wg4vxkefhs374qxmmqpyusgz289wmulex5qdwpfx7jnrxzer5s9cv83q',
  receiver: 'terra1uddnkhxgh5y3du4xjexj8m306thn4vsagc8hyh',
  memo: '',
};

describe('decodePacketData', () => {
  it('prefers plain packet_data when the chain emits it', () => {
    expect(decodePacketData(JSON.stringify(V1), undefined)).toEqual(V1);
  });

  it('falls back to hex, which is the only universally present form', () => {
    const hex = Buffer.from(JSON.stringify(V1), 'utf8').toString('hex');
    expect(decodePacketData(undefined, hex)).toEqual(V1);
  });

  it('returns null when neither form is present', () => {
    expect(decodePacketData(undefined, undefined)).toBeNull();
  });

  it('returns null for a non-JSON payload rather than throwing', () => {
    expect(decodePacketData('not json', undefined)).toBeNull();
    expect(decodePacketData(undefined, Buffer.from('binary\x00blob').toString('hex'))).toBeNull();
  });
});

describe('hexToUtf8', () => {
  it('decodes with and without an 0x prefix', () => {
    expect(hexToUtf8('68656c6c6f')).toBe('hello');
    expect(hexToUtf8('0x68656c6c6f')).toBe('hello');
  });
});

describe('readTokenPayload', () => {
  it('reads an ICS-20 v1 payload', () => {
    expect(readTokenPayload(V1)).toEqual({
      denom: 'transfer/channel-72/uluna',
      amount: '3472072181',
      sender: V1.sender,
      receiver: V1.receiver,
    });
  });

  it('preserves the full trace path unmodified', () => {
    const payload = readTokenPayload({ ...V1, denom: 'transfer/channel-1/transfer/channel-3/uosmo' });
    expect(payload?.denom).toBe('transfer/channel-1/transfer/channel-3/uosmo');
  });

  it('preserves a cw20 denom unmodified', () => {
    const denom = 'cw20:terra1vhgq25vwuhdhn9xjll0rhl2s67jzw78a4g2t78y5kz89q9lsdskq2pxcj2';
    expect(readTokenPayload({ ...V1, denom })?.denom).toBe(denom);
  });

  it('keeps an 18-decimal amount exact rather than converting to a number', () => {
    const amount = '1234567890123456789';
    const payload = readTokenPayload({ ...V1, denom: 'weth-wei', amount });
    expect(payload?.amount).toBe(amount);
  });

  it('reads an ICS-20 v2 payload with a string denom', () => {
    const payload = readTokenPayload({
      tokens: [{ denom: 'uosmo', amount: '500' }],
      sender: 'osmo1abc',
      receiver: 'terra1abc',
    });
    expect(payload).toEqual({ denom: 'uosmo', amount: '500', sender: 'osmo1abc', receiver: 'terra1abc' });
  });

  it('joins an ICS-20 v2 trace into the v1 path form the frontend expects', () => {
    const payload = readTokenPayload({
      tokens: [{ denom: { base: 'uluna', trace: ['transfer/channel-72'] }, amount: '10' }],
    });
    expect(payload?.denom).toBe('transfer/channel-72/uluna');
  });

  it('rejects non-transfer packets so interchain accounts are never recorded', () => {
    expect(readTokenPayload({ type: 'TYPE_EXECUTE_TX', data: 'abc' })).toBeNull();
    expect(readTokenPayload({ denom: 'uluna' })).toBeNull();
    expect(readTokenPayload({ amount: '100' })).toBeNull();
  });

  it('rejects a non-numeric amount', () => {
    expect(readTokenPayload({ denom: 'uluna', amount: 'lots' })).toBeNull();
  });

  it('handles null and primitives without throwing', () => {
    expect(readTokenPayload(null)).toBeNull();
    expect(readTokenPayload('string')).toBeNull();
    expect(readTokenPayload(42)).toBeNull();
  });

  it('tolerates a missing sender or receiver', () => {
    const payload = readTokenPayload({ denom: 'uluna', amount: '1' });
    expect(payload).toEqual({ denom: 'uluna', amount: '1', sender: null, receiver: null });
  });
});
