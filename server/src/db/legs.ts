import type { DecodedLeg, DecodedSend } from '../decode/events.js';
import type { DbClient } from './pool.js';

/**
 * Writes for legs and sends.
 *
 * Both use multi-row INSERT ... ON CONFLICT DO NOTHING rather than COPY into a
 * staging table. COPY cannot express conflict handling, so it would need a
 * staging table plus a merge, and the volumes here do not justify that: the
 * busiest chain is a few million rows for the whole backfill, which chunked
 * inserts absorb in minutes. The RETURNING clause is what makes rollups
 * idempotent -- only rows that were actually inserted are counted, so
 * replaying a height does not inflate the totals.
 */

const CHUNK = 500;

export interface PersistedLeg extends DecodedLeg {
  time: Date;
}

export interface PersistedSend extends DecodedSend {
  time: Date;
}

export function attachTimes<T extends { height: number }>(
  rows: readonly T[],
  times: ReadonlyMap<number, Date>,
): Array<T & { time: Date }> {
  const out: Array<T & { time: Date }> = [];
  for (const row of rows) {
    const time = times.get(row.height);
    // A row whose block time is unknown would land with a wrong timestamp and
    // corrupt both ordering and the daily rollup. Dropping it is recoverable;
    // a wrong time is not visible.
    if (!time) continue;
    out.push({ ...row, time });
  }
  return out;
}

export async function insertLegs(
  client: DbClient,
  legs: readonly PersistedLeg[],
): Promise<PersistedLeg[]> {
  const inserted: PersistedLeg[] = [];

  for (let i = 0; i < legs.length; i += CHUNK) {
    const chunk = legs.slice(i, i + CHUNK);
    const values: unknown[] = [];
    const tuples = chunk.map((leg, n) => {
      const b = n * 13;
      values.push(
        leg.chainId, leg.txHash, leg.msgIndex, leg.height, leg.time, leg.legType,
        leg.relayer, leg.srcPort, leg.srcChannel, leg.dstPort, leg.dstChannel,
        leg.sequence, JSON.stringify(leg.raw),
      );
      return `($${b + 1},$${b + 2},$${b + 3},$${b + 4},$${b + 5},$${b + 6}::leg_type,$${b + 7},$${b + 8},$${b + 9},$${b + 10},$${b + 11},$${b + 12},$${b + 13}::jsonb)`;
    });

    const { rows } = await client.query<{ chain_id: string; tx_hash: string; msg_index: number }>(
      `INSERT INTO relay_legs
         (chain_id, tx_hash, msg_index, height, time, leg_type, relayer,
          src_port, src_channel, dst_port, dst_channel, sequence, raw)
       VALUES ${tuples.join(',')}
       ON CONFLICT (chain_id, tx_hash, msg_index) DO NOTHING
       RETURNING chain_id, tx_hash, msg_index`,
      values,
    );

    const keys = new Set(rows.map((r) => `${r.chain_id}|${r.tx_hash}|${r.msg_index}`));
    for (const leg of chunk) {
      if (keys.has(`${leg.chainId}|${leg.txHash}|${leg.msgIndex}`)) inserted.push(leg);
    }
  }

  return inserted;
}

export async function insertSends(
  client: DbClient,
  sends: readonly PersistedSend[],
): Promise<number> {
  let inserted = 0;

  for (let i = 0; i < sends.length; i += CHUNK) {
    const chunk = sends.slice(i, i + CHUNK);
    const values: unknown[] = [];
    const tuples = chunk.map((send, n) => {
      const b = n * 15;
      values.push(
        send.chainId, send.srcPort, send.srcChannel, send.dstPort, send.dstChannel,
        send.sequence, send.txHash, send.msgIndex, send.height, send.time,
        send.denom, send.amount, send.sender, send.receiver, JSON.stringify(send.raw),
      );
      return `($${b + 1},$${b + 2},$${b + 3},$${b + 4},$${b + 5},$${b + 6},$${b + 7},$${b + 8},$${b + 9},$${b + 10},$${b + 11},$${b + 12},$${b + 13},$${b + 14},$${b + 15}::jsonb)`;
    });

    const { rowCount } = await client.query(
      `INSERT INTO packet_sends
         (src_chain, src_port, src_channel, dst_port, dst_channel, sequence,
          tx_hash, msg_index, height, time, denom, amount, sender, receiver, raw)
       VALUES ${tuples.join(',')}
       ON CONFLICT (src_chain, src_channel, sequence) DO NOTHING`,
      values,
    );
    inserted += rowCount ?? 0;
  }

  return inserted;
}
