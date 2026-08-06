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

export interface DecodedTx {
  legs: DecodedLeg[];
  sends: DecodedSend[];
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
  if (tx.tx_result.code !== 0) return { legs, sends };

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

  return { legs, sends };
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
