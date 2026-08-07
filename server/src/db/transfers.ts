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
 * The pairing must be per packet. Channel numbers are unique to their chain and
 * not beyond it, so `channel-0 -> channel-141` names Osmosis to the Cosmos Hub
 * and, elsewhere, an entirely different pair. Matching on the four channel
 * columns alone pairs a send with a receive that belongs to some other chain's
 * traffic, and the mapping then reports a destination the packet never went to
 * -- 717 of a thousand Osmosis transfers once claimed Axelar as their
 * destination when they had gone to the Hub, which this dashboard does not
 * index at all.
 *
 * Adding `sequence` to the join is what makes two rows the same packet. It also
 * removes the cartesian product the previous shape was written to avoid: with
 * no sequence predicate a channel carrying N legs and M sends materialises N*M
 * rows only to collapse them to one. Here the distinct send-side endpoints are
 * a few dozen rows, and each looks for a single confirming packet.
 *
 * Rows are replaced rather than merged, because a wrong mapping has to be able
 * to disappear. Both statements run in the caller's transaction, so no reader
 * sees the table empty.
 */
export async function rebuildChannelPeers(client: DbClient): Promise<number> {
  await client.query('DELETE FROM channel_peers');
  const { rowCount } = await client.query(
    `INSERT INTO channel_peers (src_chain, src_port, src_channel, dst_port, dst_channel, dst_chain)
     SELECT p.src_chain, p.src_port, p.src_channel, p.dst_port, p.dst_channel, peer.chain_id
     FROM (
       SELECT DISTINCT src_chain, src_port, src_channel, dst_port, dst_channel
       FROM packet_sends
     ) p
     CROSS JOIN LATERAL (
       -- One confirming packet is enough to name the far end, so this stops at
       -- the first hit rather than correlating a channel's whole history.
       SELECT l.chain_id
       FROM packet_sends s
       JOIN relay_legs l
         ON l.leg_type = 'receive'
        AND l.src_port = s.src_port AND l.src_channel = s.src_channel
        AND l.dst_port = s.dst_port AND l.dst_channel = s.dst_channel
        AND l.sequence = s.sequence
       WHERE s.src_chain = p.src_chain
         AND s.src_port = p.src_port AND s.src_channel = p.src_channel
         AND s.dst_port = p.dst_port AND s.dst_channel = p.dst_channel
       LIMIT 1
     ) peer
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
-- Ordered on the conflict key so two of these upserts running concurrently --
-- one per chain, from deriveTransfersForKeys and deriveUnresolvedTransfers --
-- take row locks in the same order instead of a cycle. Without this,
-- Postgres reports "deadlock detected" and aborts one of the transactions.
ORDER BY s.src_chain, s.src_channel, s.sequence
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
