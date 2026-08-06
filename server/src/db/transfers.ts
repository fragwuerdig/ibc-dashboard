import type { PacketKey } from '../decode/events.js';
import type { DbClient } from './pool.js';

/**
 * Correlation: packet sends plus their legs become transfer rows.
 *
 * The join is symmetric on purpose. Nothing here cares whether the send or the
 * legs landed first, so backfilling four chains at different speeds converges
 * to the same table as any other ordering. That is why the derive is expressed
 * over the packet key rather than driven from whichever row just arrived.
 *
 * The source chain is read from the matched send. A receive leg lands on the
 * destination chain and has no idea which chain the packet came from, so
 * deriving `from_chain` from the leg alone is not possible.
 */

/**
 * Channel topology, learned by pairing receive legs with sends.
 *
 * Both sides are reduced to their distinct channel endpoints before they meet.
 * Joining the raw tables instead is a cartesian product: the join key is the
 * four channel columns with no `sequence` predicate, so a channel carrying N
 * legs and M sends materialises N*M rows only to collapse them back to one.
 * That grows with the square of what is indexed, which is why this used to get
 * slower every day it ran. Deduplicated first, each side is a few dozen rows.
 */
export async function rebuildChannelPeers(client: DbClient): Promise<number> {
  const { rowCount } = await client.query(
    `INSERT INTO channel_peers (src_chain, src_port, src_channel, dst_port, dst_channel, dst_chain)
     SELECT s.src_chain, l.src_port, l.src_channel, l.dst_port, l.dst_channel, l.chain_id
     FROM (
       SELECT DISTINCT src_port, src_channel, dst_port, dst_channel, chain_id
       FROM relay_legs WHERE leg_type = 'receive'
     ) l
     JOIN (
       SELECT DISTINCT src_port, src_channel, dst_port, dst_channel, src_chain
       FROM packet_sends
     ) s
       ON s.src_port = l.src_port AND s.src_channel = l.src_channel
      AND s.dst_port = l.dst_port AND s.dst_channel = l.dst_channel
     ON CONFLICT DO NOTHING`,
  );
  return rowCount ?? 0;
}

const DERIVE = `
INSERT INTO transfers (
  src_chain, src_channel, sequence, src_port, dest_port, dest_channel,
  from_chain, to_chain, result_type, from_tx, to_tx, result_tx,
  initiated, completed, relayer_receive, relayer_timeout, relayer_acknowledge,
  amount, denom
)
SELECT
  s.src_chain,
  s.src_channel,
  s.sequence,
  s.src_port,
  s.dst_port,
  s.dst_channel,
  s.src_chain,
  COALESCE(recv.chain_id, peer.dst_chain),
  CASE
    WHEN ack.tx_hash IS NOT NULL THEN 'acknowledged'::transfer_result
    WHEN tmo.tx_hash IS NOT NULL THEN 'timedout'::transfer_result
    ELSE NULL
  END,
  s.tx_hash,
  recv.tx_hash,
  COALESCE(ack.tx_hash, tmo.tx_hash),
  s.time,
  COALESCE(ack.time, tmo.time),
  recv.relayer,
  tmo.relayer,
  ack.relayer,
  s.amount,
  s.denom
FROM packet_sends s
LEFT JOIN LATERAL (
  SELECT l.chain_id, l.tx_hash, l.relayer, l.time FROM relay_legs l
  WHERE l.leg_type = 'receive'
    AND l.src_port = s.src_port AND l.src_channel = s.src_channel
    AND l.dst_port = s.dst_port AND l.dst_channel = s.dst_channel
    AND l.sequence = s.sequence
  ORDER BY l.time LIMIT 1
) recv ON TRUE
LEFT JOIN LATERAL (
  SELECT l.tx_hash, l.relayer, l.time FROM relay_legs l
  WHERE l.leg_type = 'acknowledge'
    AND l.src_port = s.src_port AND l.src_channel = s.src_channel
    AND l.dst_port = s.dst_port AND l.dst_channel = s.dst_channel
    AND l.sequence = s.sequence
  ORDER BY l.time LIMIT 1
) ack ON TRUE
LEFT JOIN LATERAL (
  SELECT l.tx_hash, l.relayer, l.time FROM relay_legs l
  WHERE l.leg_type = 'timeout'
    AND l.src_port = s.src_port AND l.src_channel = s.src_channel
    AND l.dst_port = s.dst_port AND l.dst_channel = s.dst_channel
    AND l.sequence = s.sequence
  ORDER BY l.time LIMIT 1
) tmo ON TRUE
LEFT JOIN channel_peers peer
  ON peer.src_chain = s.src_chain AND peer.src_port = s.src_port
 AND peer.src_channel = s.src_channel AND peer.dst_port = s.dst_port
 AND peer.dst_channel = s.dst_channel
`;

const UPSERT = `
ON CONFLICT (src_chain, src_channel, sequence) DO UPDATE SET
  to_chain            = EXCLUDED.to_chain,
  result_type         = EXCLUDED.result_type,
  to_tx               = EXCLUDED.to_tx,
  result_tx           = EXCLUDED.result_tx,
  completed           = EXCLUDED.completed,
  relayer_receive     = EXCLUDED.relayer_receive,
  relayer_timeout     = EXCLUDED.relayer_timeout,
  relayer_acknowledge = EXCLUDED.relayer_acknowledge
`;

/** Derives every transfer whose send is already stored. Used by backfill after
 *  a window lands, and to rebuild from raw rows without re-crawling. */
export async function deriveAllTransfers(client: DbClient): Promise<number> {
  const { rowCount } = await client.query(`${DERIVE} ${UPSERT}`);
  return rowCount ?? 0;
}

/**
 * Re-derives the transfers that were waiting on topology.
 *
 * A packet that never reaches its destination -- a timeout, or a send whose
 * counterparty chain is not indexed -- has no receive leg to read `to_chain`
 * off, so it can only be resolved from `channel_peers`. If the channel was not
 * yet known when the send landed, that row keeps a null `to_chain` forever:
 * nothing touches its key again, because no further legs are coming.
 *
 * So this runs after each topology refresh, and is bounded by it: the only
 * rows it can change are the ones the refresh just taught us about.
 */
export async function deriveUnresolvedTransfers(client: DbClient): Promise<number> {
  const { rowCount } = await client.query(
    `${DERIVE.replace(
      'FROM packet_sends s',
      `FROM packet_sends s
       JOIN transfers unresolved
         ON unresolved.src_chain = s.src_chain
        AND unresolved.src_channel = s.src_channel
        AND unresolved.sequence = s.sequence
        AND unresolved.to_chain IS NULL`,
    )} ${UPSERT}`,
  );
  return rowCount ?? 0;
}

/**
 * Derives only the packets touched by a batch.
 *
 * Keys are supplied by whichever side just landed -- legs or sends -- so a leg
 * arriving before its send still triggers a derive once the send appears, and
 * vice versa.
 */
export async function deriveTransfersForKeys(
  client: DbClient,
  keys: readonly PacketKey[],
): Promise<number> {
  if (keys.length === 0) return 0;

  const unique = new Map<string, PacketKey>();
  for (const key of keys) {
    unique.set(`${key.srcPort}|${key.srcChannel}|${key.dstPort}|${key.dstChannel}|${key.sequence}`, key);
  }
  const list = [...unique.values()];

  const values: unknown[] = [];
  const tuples = list.map((key, n) => {
    const b = n * 5;
    values.push(key.srcPort, key.srcChannel, key.dstPort, key.dstChannel, key.sequence);
    return `($${b + 1},$${b + 2},$${b + 3},$${b + 4},$${b + 5}::bigint)`;
  });

  const filtered = `
    WITH touched (src_port, src_channel, dst_port, dst_channel, sequence)
      AS (VALUES ${tuples.join(',')})
    ${DERIVE.replace(
      'FROM packet_sends s',
      `FROM packet_sends s
       JOIN touched t
         ON t.src_port = s.src_port AND t.src_channel = s.src_channel
        AND t.dst_port = s.dst_port AND t.dst_channel = s.dst_channel
        AND t.sequence = s.sequence`,
    )}
    ${UPSERT}
  `;

  const { rowCount } = await client.query(filtered, values);
  return rowCount ?? 0;
}
