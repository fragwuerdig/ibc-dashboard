import type { RpcEvent, RpcTx } from '../rpc/schemas.js';
import { decodePacketData, readTokenPayload } from './packet.js';

export type LegType = 'receive' | 'acknowledge' | 'timeout';

const LEG_EVENT_TYPE: Record<string, LegType> = {
  recv_packet: 'receive',
  acknowledge_packet: 'acknowledge',
  timeout_packet: 'timeout',
};

/** Message types whose `message` event identifies the transaction signer. */
const SIGNER_ACTIONS = new Set([
  '/ibc.core.channel.v1.MsgRecvPacket',
  '/ibc.core.channel.v1.MsgAcknowledgement',
  '/ibc.core.channel.v1.MsgTimeout',
  '/ibc.core.channel.v1.MsgTimeoutOnClose',
  '/ibc.applications.transfer.v1.MsgTransfer',
]);

const CLIENT_UPDATE_ACTION = '/ibc.core.client.v1.MsgUpdateClient';

export interface PacketKey {
  srcPort: string;
  srcChannel: string;
  dstPort: string;
  dstChannel: string;
  /** Kept as a string: sequences exceed the safe integer range on busy chains. */
  sequence: string;
}

export interface DecodedLeg extends PacketKey {
  chainId: string;
  txHash: string;
  msgIndex: number;
  height: number;
  legType: LegType;
  relayer: string;
  raw: unknown;
}

export interface DecodedSend extends PacketKey {
  chainId: string;
  txHash: string;
  msgIndex: number;
  height: number;
  denom: string;
  amount: string;
  sender: string | null;
  receiver: string | null;
  raw: unknown;
}

export interface FeeCoin {
  denom: string;
  /** Kept as a string: 18-decimal denominations exceed the safe integer range. */
  amount: string;
}

/**
 * What one relayer transaction cost, at transaction grain.
 *
 * A relay transaction commonly carries several packet messages under a single
 * fee, so this is deliberately not per-leg -- summing a per-leg copy would
 * multiply the same spend by the batching factor.
 */
export interface DecodedFee {
  chainId: string;
  txHash: string;
  height: number;
  payer: string;
  coins: FeeCoin[];
  gasWanted: number | null;
  gasUsed: number | null;
}

export interface DecodedTx {
  legs: DecodedLeg[];
  sends: DecodedSend[];
  /** Null when the transaction is not relayer spend -- see `decodeFee`. */
  fee: DecodedFee | null;
  /**
   * What the *sender* paid to start a transfer. Null unless the transaction is
   * user spend -- see `decodeSenderFee`.
   *
   * Deliberately a separate field rather than a discriminator on `fee`: the two
   * are written to different tables, and a caller that treats them as one kind
   * is the exact mistake that would put a user's cost into a relayer's total.
   */
  senderFee: DecodedFee | null;
}

export function attributeMap(event: RpcEvent): Record<string, string> {
  const out: Record<string, string> = {};
  for (const attr of event.attributes) {
    if (attr.key) out[attr.key] = attr.value ?? '';
  }
  return out;
}

/**
 * Turns one transaction into its legs and sends.
 *
 * Events are keyed by `msg_index` because a relay transaction routinely
 * bundles MsgUpdateClient with several packet messages. Client updates carry
 * no sequence or channel pair and have no slot in the API's tx_type union, so
 * they produce nothing here.
 */
export function decodeTx(chainId: string, tx: RpcTx): DecodedTx {
  const legs: DecodedLeg[] = [];
  const sends: DecodedSend[] = [];

  // A failed transaction changes no state, so it relayed nothing.
  if (tx.tx_result.code !== 0) return { legs, sends, fee: null, senderFee: null };

  const events = tx.tx_result.events;
  const height = Number(tx.height);
  const signers = signersByMsgIndex(events);
  const feePayer = findFeePayer(events);

  events.forEach((event, eventIndex) => {
    const attrs = attributeMap(event);
    const msgIndex = resolveMsgIndex(attrs, eventIndex);
    const key = readPacketKey(attrs);
    if (!key) return;

    const legType = LEG_EVENT_TYPE[event.type];
    if (legType) {
      const relayer = signers.get(msgIndex) ?? feePayer;
      if (!relayer) return; // Without a signer the row cannot answer "who relayed this".
      legs.push({ ...key, chainId, txHash: tx.hash, msgIndex, height, legType, relayer, raw: event });
      return;
    }

    if (event.type === 'send_packet') {
      const payload = readTokenPayload(decodePacketData(attrs.packet_data, attrs.packet_data_hex));
      if (!payload) return; // Not a fungible token transfer.
      sends.push({
        ...key,
        chainId,
        txHash: tx.hash,
        msgIndex,
        height,
        denom: payload.denom,
        amount: payload.amount,
        sender: payload.sender,
        receiver: payload.receiver,
        raw: event,
      });
    }
  });

  const relayed = legs.length > 0 || hasClientUpdate(events);

  return {
    legs,
    sends,
    fee: decodeFee(chainId, tx, events, legs.length > 0),
    // A transaction that both sends and relays is relayer spend, not user
    // spend: `relayed` excludes it here so the same fee is never recorded on
    // both sides.
    senderFee: !relayed && sends.length > 0 ? readFee(chainId, tx, events) : null,
  };
}

/**
 * The transaction's fee, when the transaction is relayer spend.
 *
 * Qualification is the whole point of this function. The ingester searches for
 * MsgTransfer alongside the packet messages, and a transfer is a *user*
 * paying to start a transfer -- counting it would attribute the sender's cost
 * to the relayer. A transaction qualifies when it delivered a packet or
 * updated a light client; relayers pay for the latter continuously even with
 * nothing to relay, and those transactions carry no legs at all.
 */
function decodeFee(
  chainId: string,
  tx: RpcTx,
  events: readonly RpcEvent[],
  hasLegs: boolean,
): DecodedFee | null {
  if (!hasLegs && !hasClientUpdate(events)) return null;
  return readFee(chainId, tx, events);
}

/**
 * The cost of a transaction, with no judgement about whose cost it is.
 *
 * Qualification lives in the callers -- `decodeFee` for relayer spend and the
 * `senderFee` branch of `decodeTx` for user spend -- so the two can never
 * disagree about how a fee is read, only about which transactions count.
 */
function readFee(chainId: string, tx: RpcTx, events: readonly RpcEvent[]): DecodedFee | null {
  const payer = findFeePayer(events) ?? findAccSeqAddress(events);
  if (!payer) return null; // Without a payer the row cannot answer "whose cost is this".

  return {
    chainId,
    txHash: tx.hash,
    height: Number(tx.height),
    payer,
    coins: parseCoins(findFeeValue(events)),
    gasWanted: optionalInt(tx.tx_result.gas_wanted),
    gasUsed: optionalInt(tx.tx_result.gas_used),
  };
}

function hasClientUpdate(events: readonly RpcEvent[]): boolean {
  return events.some(
    (event) =>
      event.type === 'update_client' ||
      (event.type === 'message' && attributeMap(event).action === CLIENT_UPDATE_ACTION),
  );
}

function findFeeValue(events: readonly RpcEvent[]): string {
  for (const event of events) {
    if (event.type !== 'tx') continue;
    const fee = attributeMap(event).fee;
    if (fee !== undefined) return fee;
  }
  return '';
}

/**
 * Payer of last resort, read from `acc_seq`.
 *
 * Osmosis emits no `fee_payer` attribute at all, but every chain here emits
 * `acc_seq` as `<address>/<sequence>`, so the address is recoverable.
 */
function findAccSeqAddress(events: readonly RpcEvent[]): string | null {
  for (const event of events) {
    if (event.type !== 'tx') continue;
    const accSeq = attributeMap(event).acc_seq;
    const address = accSeq?.split('/')[0];
    if (address) return address;
  }
  return null;
}

/**
 * Parses a Cosmos coin list such as `1742uaxl` or `1000uatom,500uosmo`.
 *
 * An empty fee is legal and means zero -- Noble emits it. Denominations are
 * not restricted to `u`-prefixed symbols: `weth-wei` and `ibc/<hash>` both
 * appear in the recorded fixtures, so everything after the leading digits is
 * the denomination.
 */
export function parseCoins(value: string): FeeCoin[] {
  const coins: FeeCoin[] = [];
  for (const part of value.split(',')) {
    const match = /^(\d+)(.+)$/.exec(part.trim());
    if (!match) continue;
    coins.push({ amount: match[1]!, denom: match[2]! });
  }
  return coins;
}

function optionalInt(value: string | undefined): number | null {
  if (value === undefined || value === '') return null;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : null;
}

/**
 * Maps message index to signer address.
 *
 * Several `message` events can share one `msg_index` -- the signer's and, on a
 * receive, the token recipient's. Only the event carrying an `action` is the
 * message's own, so the others must not win.
 */
function signersByMsgIndex(events: readonly RpcEvent[]): Map<number, string> {
  const signers = new Map<number, string>();
  for (const event of events) {
    if (event.type !== 'message') continue;
    const attrs = attributeMap(event);
    if (attrs.msg_index === undefined || !attrs.sender) continue;
    if (!attrs.action || !SIGNER_ACTIONS.has(attrs.action)) continue;
    signers.set(Number(attrs.msg_index), attrs.sender);
  }
  return signers;
}

/** Fallback signer. Osmosis emits no `tx` fee_payer attribute at all. */
function findFeePayer(events: readonly RpcEvent[]): string | null {
  for (const event of events) {
    if (event.type !== 'tx') continue;
    const payer = attributeMap(event).fee_payer;
    if (payer) return payer;
  }
  return null;
}

/**
 * Chains running current SDK releases tag every IBC event with `msg_index`.
 * When it is absent the event's array position is used instead: it is unique
 * within the transaction, which is all the primary key requires.
 */
function resolveMsgIndex(attrs: Record<string, string>, eventIndex: number): number {
  const raw = attrs.msg_index;
  if (raw === undefined || raw === '') return eventIndex;
  const parsed = Number(raw);
  return Number.isInteger(parsed) ? parsed : eventIndex;
}

function readPacketKey(attrs: Record<string, string>): PacketKey | null {
  const {
    packet_src_port: srcPort,
    packet_src_channel: srcChannel,
    packet_dst_port: dstPort,
    packet_dst_channel: dstChannel,
    packet_sequence: sequence,
  } = attrs;

  if (!srcPort || !srcChannel || !dstPort || !dstChannel || !sequence) return null;
  if (!/^\d+$/.test(sequence)) return null;
  return { srcPort, srcChannel, dstPort, dstChannel, sequence };
}
