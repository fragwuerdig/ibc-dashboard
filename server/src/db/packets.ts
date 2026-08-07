import type { FeeCoin, LegType, PacketKey } from '../decode/events.js';
import type { DbPool } from './pool.js';

/**
 * One packet's whole life, assembled from the tables that already hold it.
 *
 * Assembled at read time rather than materialised: a packet is at most four
 * rows and every join key is already indexed, so a second write path would buy
 * nothing and could drift from the first.
 *
 * The lookup accepts *either* end of the channel pair. A Transactions-tab row
 * can be an acknowledge leg, which is observed on the source chain, or a
 * receive leg, which is observed on the destination and cannot name its source
 * chain without `channel_peers` having seen traffic in that direction.
 * Requiring the canonical source-end key would make those rows unreachable;
 * accepting either end pushes the resolution here, where failing to resolve
 * degrades into exactly the state the view has to render anyway.
 */

export type HopKind = 'transfer' | LegType;

export type HopState =
  /** The hop was indexed. */
  | 'present'
  /** The packet is in flight and this hop has not happened yet. */
  | 'pending'
  /** The hop happened, or may have, outside what this dashboard indexes. */
  | 'not_indexed'
  /** The hop cannot exist for this packet -- a receive on a timed-out packet. */
  | 'not_applicable';

export interface PacketHop {
  kind: HopKind;
  state: HopState;
  /** Why the hop is not `present`. Null when it is. */
  reason: string | null;
  chainId: string | null;
  txHash: string | null;
  height: number | null;
  time: string | null;
  /** Who signed: the sender for a transfer, the relayer for every other hop. */
  signer: string | null;
  /**
   * What that transaction cost its signer, in native coins. Null when the
   * transaction predates fee capture, which is not the same as a zero fee.
   */
  fee: FeeCoin[] | null;
  port: string;
  channel: string;
}

export type PacketResult = 'acknowledged' | 'timedout' | 'in_flight';

export interface PacketCycle extends PacketKey {
  srcChain: string | null;
  dstChain: string | null;
  result: PacketResult;
  sender: string | null;
  receiver: string | null;
  amount: string | null;
  denom: string | null;
  hops: PacketHop[];
}

interface SendRow {
  src_chain: string;
  tx_hash: string;
  height: string;
  time: string;
  sender: string | null;
  receiver: string | null;
  denom: string;
  amount: string;
  fee: FeeCoin[] | null;
}

interface LegRow {
  chain_id: string;
  tx_hash: string;
  height: string;
  time: string;
  leg_type: LegType;
  relayer: string;
  fee: FeeCoin[] | null;
}

/** `PacketKey` is camel-cased, so every read of it aliases explicitly. */
const PACKET_COLUMNS = `src_port  AS "srcPort",
                        src_channel AS "srcChannel",
                        dst_port  AS "dstPort",
                        dst_channel AS "dstChannel",
                        sequence::text AS sequence`;

/**
 * Rows are selected by the four channel columns plus the sequence, which is
 * what `relay_legs_packet_idx` and `packet_sends_packet_idx` exist to serve.
 */
const SEND_BY_KEY = `
  SELECT s.src_chain, s.tx_hash, s.height::text AS height, s.time, s.sender, s.receiver,
         s.denom, s.amount::text AS amount, t.fee
  FROM packet_sends s
  LEFT JOIN transfer_txs t ON t.chain_id = s.src_chain AND t.tx_hash = s.tx_hash
  WHERE s.src_port = $1 AND s.src_channel = $2 AND s.dst_port = $3 AND s.dst_channel = $4
    AND s.sequence = $5`;

const LEGS_BY_KEY = `
  SELECT l.chain_id, l.tx_hash, l.height::text AS height, l.time,
         l.leg_type::text AS leg_type, l.relayer, r.fee
  FROM relay_legs l
  LEFT JOIN relay_txs r ON r.chain_id = l.chain_id AND r.tx_hash = l.tx_hash
  WHERE l.src_port = $1 AND l.src_channel = $2 AND l.dst_port = $3 AND l.dst_channel = $4
    AND l.sequence = $5
  ORDER BY l.time, l.msg_index`;

/**
 * Finds the packet a channel end and sequence refer to.
 *
 * Tried in order of certainty: a send names the packet outright, an
 * acknowledge or timeout leg is observed on the source chain, and a receive leg
 * is observed on the destination.
 */
async function resolveKey(
  pool: DbPool,
  chain: string,
  channel: string,
  sequence: string,
): Promise<PacketKey | null> {
  const asSource = await pool.query<PacketKey>(
    `SELECT ${PACKET_COLUMNS} FROM packet_sends
     WHERE src_chain = $1 AND src_channel = $2 AND sequence = $3
     UNION
     SELECT ${PACKET_COLUMNS} FROM relay_legs
     WHERE chain_id = $1 AND src_channel = $2 AND sequence = $3
       AND leg_type IN ('acknowledge', 'timeout')
     LIMIT 1`,
    [chain, channel, sequence],
  );
  if (asSource.rows.length > 0) return asSource.rows[0]!;

  const asDestination = await pool.query<PacketKey>(
    `SELECT ${PACKET_COLUMNS} FROM relay_legs
     WHERE chain_id = $1 AND dst_channel = $2 AND sequence = $3 AND leg_type = 'receive'
     LIMIT 1`,
    [chain, channel, sequence],
  );
  return asDestination.rows[0] ?? null;
}

/**
 * The other end of a channel pair, for a packet seen from one end only.
 *
 * Both lookups pin the end that is already known, because a channel number is
 * unique to its chain and not beyond it: `channel-0 -> channel-141` is Osmosis
 * to the Cosmos Hub, and is also some other pair entirely. Matching on the four
 * channel columns alone returns whichever row came first, which is how a
 * transfer to the Hub came to report Axelar as its destination. The primary key
 * of `channel_peers` includes the chain for exactly this reason, and the
 * transfer derive in `transfers.ts` has always joined on all of it.
 */
async function peerSourceChain(
  pool: DbPool,
  key: PacketKey,
  dstChain: string,
): Promise<string | null> {
  const { rows } = await pool.query<{ src_chain: string }>(
    `SELECT src_chain FROM channel_peers
     WHERE src_port = $1 AND src_channel = $2 AND dst_port = $3 AND dst_channel = $4
       AND dst_chain = $5
     LIMIT 1`,
    [key.srcPort, key.srcChannel, key.dstPort, key.dstChannel, dstChain],
  );
  return rows[0]?.src_chain ?? null;
}

async function peerDestinationChain(
  pool: DbPool,
  key: PacketKey,
  srcChain: string,
): Promise<string | null> {
  const { rows } = await pool.query<{ dst_chain: string }>(
    `SELECT dst_chain FROM channel_peers
     WHERE src_port = $1 AND src_channel = $2 AND dst_port = $3 AND dst_channel = $4
       AND src_chain = $5
     LIMIT 1`,
    [key.srcPort, key.srcChannel, key.dstPort, key.dstChannel, srcChain],
  );
  return rows[0]?.dst_chain ?? null;
}

export async function readPacketCycle(
  pool: DbPool,
  chain: string,
  channel: string,
  sequence: string,
): Promise<PacketCycle | null> {
  const key = await resolveKey(pool, chain, channel, sequence);
  if (!key) return null;

  const params = [key.srcPort, key.srcChannel, key.dstPort, key.dstChannel, key.sequence];
  const [sends, legs] = await Promise.all([
    pool.query<SendRow>(SEND_BY_KEY, params),
    pool.query<LegRow>(LEGS_BY_KEY, params),
  ]);

  const send = sends.rows[0] ?? null;
  const leg = (type: LegType) => legs.rows.find((row) => row.leg_type === type) ?? null;
  const receive = leg('receive');
  const acknowledge = leg('acknowledge');
  const timeout = leg('timeout');

  // Resolved in this order so each lookup has an end to pin: a receive leg
  // names the destination outright, and everything else names the source.
  const observedDst = receive?.chain_id ?? null;
  const srcChain =
    send?.src_chain ??
    acknowledge?.chain_id ??
    timeout?.chain_id ??
    (observedDst ? await peerSourceChain(pool, key, observedDst) : null);
  const dstChain =
    observedDst ?? (srcChain ? await peerDestinationChain(pool, key, srcChain) : null);

  const result: PacketResult = timeout
    ? 'timedout'
    : acknowledge
      ? 'acknowledged'
      : 'in_flight';

  const hops: PacketHop[] = [
    transferHop(key, send, srcChain),
    receiveHop(key, receive, dstChain, result),
    terminalHop(key, timeout ?? acknowledge, timeout ? 'timeout' : 'acknowledge', srcChain),
  ];

  return {
    ...key,
    srcChain,
    dstChain,
    result,
    sender: send?.sender ?? null,
    receiver: send?.receiver ?? null,
    amount: send?.amount ?? null,
    denom: send?.denom ?? null,
    hops,
  };
}

function transferHop(key: PacketKey, send: SendRow | null, srcChain: string | null): PacketHop {
  const base = { kind: 'transfer' as const, port: key.srcPort, channel: key.srcChannel };

  if (!send) {
    return {
      ...base,
      state: 'not_indexed',
      // Two causes, one presentation: the source chain is outside the indexed
      // set, or the packet carries no fungible token payload and was never
      // recorded as a send. Neither is knowable from here, and neither changes
      // what the reader can do about it.
      reason: srcChain
        ? 'No transfer indexed for this packet'
        : 'The source chain is outside the chains this dashboard indexes',
      chainId: srcChain,
      txHash: null,
      height: null,
      time: null,
      signer: null,
      fee: null,
    };
  }

  return {
    ...base,
    state: 'present',
    reason: null,
    chainId: send.src_chain,
    txHash: send.tx_hash,
    height: Number(send.height),
    time: send.time,
    signer: send.sender,
    fee: send.fee,
  };
}

function receiveHop(
  key: PacketKey,
  receive: LegRow | null,
  dstChain: string | null,
  result: PacketResult,
): PacketHop {
  const base = { kind: 'receive' as const, port: key.dstPort, channel: key.dstChannel };

  if (receive) {
    return {
      ...base,
      state: 'present',
      reason: null,
      chainId: receive.chain_id,
      txHash: receive.tx_hash,
      height: Number(receive.height),
      time: receive.time,
      signer: receive.relayer,
      fee: receive.fee,
    };
  }

  // A packet cannot be acknowledged without having been received: the
  // acknowledgement is written on the source chain in response to what the
  // destination did. So an acknowledged packet with no receive leg means the
  // receive is missing from the index, not that it is still coming. Calling
  // that "pending" contradicts the status shown one line above it.
  if (result === 'acknowledged') {
    return {
      ...base,
      state: 'not_indexed',
      reason: dstChain
        ? 'The acknowledgement proves this happened, but the receive is not indexed'
        : 'The destination chain is outside the chains this dashboard indexes',
      chainId: dstChain,
      txHash: null,
      height: null,
      time: null,
      signer: null,
      fee: null,
    };
  }

  return {
    ...base,
    state: result === 'timedout' ? 'not_applicable' : 'pending',
    reason:
      result === 'timedout'
        ? 'The packet timed out, so it was never received'
        : 'Waiting to be received on the destination chain',
    chainId: dstChain,
    txHash: null,
    height: null,
    time: null,
    signer: null,
    fee: null,
  };
}

function terminalHop(
  key: PacketKey,
  leg: LegRow | null,
  kind: 'acknowledge' | 'timeout',
  srcChain: string | null,
): PacketHop {
  // Acknowledge and timeout are alternatives, not a sequence, so only the one
  // that applies is emitted. Both land back on the source chain.
  const base = { kind, port: key.srcPort, channel: key.srcChannel };

  if (leg) {
    return {
      ...base,
      state: 'present',
      reason: null,
      chainId: leg.chain_id,
      txHash: leg.tx_hash,
      height: Number(leg.height),
      time: leg.time,
      signer: leg.relayer,
      fee: leg.fee,
    };
  }

  return {
    ...base,
    state: 'pending',
    reason: 'Waiting to be acknowledged on the source chain',
    chainId: srcChain,
    txHash: null,
    height: null,
    time: null,
    signer: null,
    fee: null,
  };
}
