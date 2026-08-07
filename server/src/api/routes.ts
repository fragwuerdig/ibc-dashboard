import type { DbPool } from '../db/pool.js';
import { readPacketCycle, type PacketCycle } from '../db/packets.js';
import {
  HttpError,
  parseChain,
  parseLimit,
  parsePage,
  parseRelayers,
  parseSequence,
  requireParam,
  parseTimestamp,
} from './params.js';

/**
 * The four endpoints the dashboard calls, reproduced exactly.
 *
 * Field names, types, and nullability come from the interfaces in
 * src/lib/queries.ts. Two type details are easy to get wrong and both are
 * asserted by the contract tests: `amount`, `sequence`, `seq`, and
 * amount_txs's `count` are strings, while binned_txs's `tx_count` is a number.
 */

/** Ordering must be total. Both grids accumulate pages client-side, so any
 *  ambiguity between equal sort keys duplicates or drops rows. */
const TRANSFER_ORDER = 'ORDER BY completed DESC, src_chain, src_channel, sequence';
const LEG_ORDER = 'ORDER BY time DESC, chain_id, tx_hash, msg_index';

export interface TransferRow {
  result_type: string;
  from_tx: string | null;
  to_tx: string | null;
  result_tx: string | null;
  from_chain: string;
  to_chain: string;
  seq: string;
  initiated: string;
  completed: string;
  relayer_receive: string | null;
  relayer_timeout: string | null;
  relayer_acknowledge: string | null;
  amount: string;
  denom: string;
  src_channel: string;
  dest_channel: string;
}

export async function getTransfers(pool: DbPool, query: URLSearchParams): Promise<TransferRow[]> {
  const limit = parseLimit(query.get('limit'));
  const page = parsePage(query.get('page'));
  const from = parseChain(query.get('fromChain'));
  const to = parseChain(query.get('toChain'));
  const start = parseTimestamp(query.get('timestampStart'));
  const end = parseTimestamp(query.get('timestampEnd'));

  const where = ['result_type IS NOT NULL'];
  const values: unknown[] = [];

  if (from) { values.push(from); where.push(`from_chain = $${values.length}`); }
  if (to) { values.push(to); where.push(`to_chain = $${values.length}`); }
  if (start) { values.push(start); where.push(`completed >= $${values.length}`); }
  if (end) { values.push(end); where.push(`completed <= $${values.length}`); }

  values.push(limit, page * limit);

  const { rows } = await pool.query<TransferRow>(
    `SELECT
       result_type::text          AS result_type,
       from_tx, to_tx, result_tx,
       from_chain,
       COALESCE(to_chain, '')     AS to_chain,
       sequence::text             AS seq,
       initiated, completed,
       relayer_receive, relayer_timeout, relayer_acknowledge,
       amount::text               AS amount,
       denom,
       src_channel,
       dest_channel
     FROM transfers
     WHERE ${where.join(' AND ')}
     ${TRANSFER_ORDER}
     LIMIT $${values.length - 1} OFFSET $${values.length}`,
    values,
  );
  return rows;
}

export interface RelayTxRow {
  tx_type: string;
  relayer: string;
  src_port: string;
  src_channel: string;
  dest_port: string;
  dest_channel: string;
  sequence: string;
  time: string;
  tx: string;
  chain_id: string;
}

export async function getRelayTxs(pool: DbPool, query: URLSearchParams): Promise<RelayTxRow[]> {
  const limit = parseLimit(query.get('limit'));
  const page = parsePage(query.get('page'));
  const chain = parseChain(query.get('chain'));
  const relayers = parseRelayers(query.get('relayers'));
  const start = parseTimestamp(query.get('timestampStart'));
  const end = parseTimestamp(query.get('timestampEnd'));

  const where: string[] = [];
  const values: unknown[] = [];

  if (chain) { values.push(chain); where.push(`chain_id = $${values.length}`); }
  if (relayers) { values.push(relayers); where.push(`relayer = ANY($${values.length}::text[])`); }
  if (start) { values.push(start); where.push(`time >= $${values.length}`); }
  if (end) { values.push(end); where.push(`time <= $${values.length}`); }

  values.push(limit, page * limit);

  const { rows } = await pool.query<RelayTxRow>(
    `SELECT
       leg_type::text  AS tx_type,
       relayer,
       src_port,
       src_channel,
       dst_port        AS dest_port,
       dst_channel     AS dest_channel,
       sequence::text  AS sequence,
       time,
       tx_hash         AS tx,
       chain_id
     FROM relay_legs
     ${where.length > 0 ? `WHERE ${where.join(' AND ')}` : ''}
     ${LEG_ORDER}
     LIMIT $${values.length - 1} OFFSET $${values.length}`,
    values,
  );
  return rows;
}

export interface BinnedRow {
  day: string;
  tx_count: number;
}

/**
 * Thirty daily buckets, zero-filled.
 *
 * src/components/BinnedTransactions.tsx indexes bins[i] for i < 30 when
 * building axis ticks, so omitting quiet days would shorten the axis rather
 * than show a gap.
 */
export async function getBinnedTxs(pool: DbPool, query: URLSearchParams): Promise<BinnedRow[]> {
  const relayers = parseRelayers(query.get('relayers'));

  const { rows } = await pool.query<{ day: string; tx_count: string }>(
    `WITH days AS (
       SELECT generate_series(
         (now() AT TIME ZONE 'UTC')::date - INTERVAL '29 days',
         (now() AT TIME ZONE 'UTC')::date,
         INTERVAL '1 day'
       )::date AS day
     )
     SELECT days.day::text AS day,
            COALESCE(SUM(c.leg_count), 0)::text AS tx_count
     FROM days
     LEFT JOIN daily_leg_counts c
       ON c.day = days.day
      AND ($1::text[] IS NULL OR c.relayer = ANY($1::text[]))
     GROUP BY days.day
     ORDER BY days.day`,
    [relayers],
  );

  // tx_count is a number in the contract, unlike amount_txs's string count.
  return rows.map((row) => ({ day: row.day, tx_count: Number(row.tx_count) }));
}

export interface AmountRow {
  type: string;
  count: string;
}

const LEG_TYPES = ['receive', 'acknowledge', 'timeout'] as const;

/**
 * All-time leg counts by type.
 *
 * Served from the rollup because this endpoint carries no time filter at all;
 * answering it from relay_legs would scan the whole table on every request.
 * All three types are always present so the UI renders three donuts even when
 * a relayer has never timed a packet out.
 */
export async function getAmountTxs(pool: DbPool, query: URLSearchParams): Promise<AmountRow[]> {
  const relayers = parseRelayers(query.get('relayers'));

  const { rows } = await pool.query<{ leg_type: string; count: string }>(
    `SELECT leg_type::text AS leg_type, COALESCE(SUM(leg_count), 0)::text AS count
     FROM daily_leg_counts
     WHERE ($1::text[] IS NULL OR relayer = ANY($1::text[]))
     GROUP BY leg_type`,
    [relayers],
  );

  const byType = new Map(rows.map((row) => [row.leg_type, row.count]));
  return LEG_TYPES.map((type) => ({ type, count: byType.get(type) ?? '0' }));
}

export interface FeeTotalRow {
  chain_id: string;
  denom: string;
  /** Native amount in base units, as a string -- 18-decimal denominations
   *  exceed the safe integer range. */
  amount: string;
  tx_count: string;
  /** Null when the denomination has no cached price. Never zero: an unpriced
   *  denomination is unknown, not worthless. */
  usd: string | null;
  /** When the price was fetched, so the figure can be captioned with it. */
  priced_at: string | null;
}

/**
 * Relayer spend per chain and denomination.
 *
 * Served from the rollup rather than relay_txs: the summary carries no time
 * filter at all, so answering it from the transaction table would scan every
 * row on every request.
 */
export async function getFeeTotals(pool: DbPool, query: URLSearchParams): Promise<FeeTotalRow[]> {
  const relayers = parseRelayers(query.get('relayers'));
  const chain = parseChain(query.get('chain'));
  const start = parseTimestamp(query.get('timestampStart'));
  const end = parseTimestamp(query.get('timestampEnd'));

  const where: string[] = [];
  const values: unknown[] = [];

  if (relayers) { values.push(relayers); where.push(`f.payer = ANY($${values.length}::text[])`); }
  if (chain) { values.push(chain); where.push(`f.chain_id = $${values.length}`); }
  if (start) { values.push(start); where.push(`f.day >= ($${values.length}::timestamptz AT TIME ZONE 'UTC')::date`); }
  if (end) { values.push(end); where.push(`f.day <= ($${values.length}::timestamptz AT TIME ZONE 'UTC')::date`); }

  const { rows } = await pool.query<FeeTotalRow>(
    `SELECT f.chain_id,
            f.denom,
            SUM(f.amount)::text   AS amount,
            SUM(f.tx_count)::text AS tx_count,
            CASE
              WHEN p.usd IS NULL THEN NULL
              -- Fees are stored in base units; the price is per whole token.
              ELSE (SUM(f.amount) / power(10, p.decimals) * p.usd)::text
            END AS usd,
            p.fetched_at AS priced_at
     FROM daily_relay_fees f
     LEFT JOIN denom_prices p ON p.denom = f.denom
     ${where.length > 0 ? `WHERE ${where.join(' AND ')}` : ''}
     GROUP BY f.chain_id, f.denom, p.usd, p.decimals, p.fetched_at
     ORDER BY f.chain_id, f.denom`,
    values,
  );
  return rows;
}

export interface BinnedFeeRow {
  day: string;
  /** Summed across denominations at each denomination's current price.
   *  Unpriced denominations contribute nothing rather than distorting the bar. */
  usd: number;
}

/**
 * Thirty daily buckets of USD spend, zero-filled.
 *
 * Zero-filled for the same reason binned_txs is: the chart indexes fixed
 * positions when building axis ticks, so a quiet day must be a zero bar rather
 * than a missing entry that shortens the axis.
 *
 * Amounts are scaled out of base units before the price is applied. Skipping
 * that step overstates every figure by 10^decimals.
 */
export async function getBinnedFees(pool: DbPool, query: URLSearchParams): Promise<BinnedFeeRow[]> {
  const relayers = parseRelayers(query.get('relayers'));

  const { rows } = await pool.query<{ day: string; usd: string }>(
    `WITH days AS (
       SELECT generate_series(
         (now() AT TIME ZONE 'UTC')::date - INTERVAL '29 days',
         (now() AT TIME ZONE 'UTC')::date,
         INTERVAL '1 day'
       )::date AS day
     )
     SELECT days.day::text AS day,
            COALESCE(SUM(f.amount / power(10, p.decimals) * p.usd), 0)::text AS usd
     FROM days
     LEFT JOIN daily_relay_fees f
       ON f.day = days.day
      AND ($1::text[] IS NULL OR f.payer = ANY($1::text[]))
     LEFT JOIN denom_prices p ON p.denom = f.denom
     GROUP BY days.day
     ORDER BY days.day`,
    [relayers],
  );

  return rows.map((row) => ({ day: row.day, usd: Number(row.usd) }));
}

/**
 * One packet's whole life, keyed from either end of its channel pair.
 *
 * Unlike the paged endpoints this one can legitimately fail to answer: a key
 * that is unusable is a 400 and a packet nobody indexed is a 404, neither of
 * which is an internal error. Both are raised as `HttpError`.
 */
export async function getPacket(pool: DbPool, query: URLSearchParams): Promise<PacketCycle> {
  const chain = requireParam(query.get('chain'), 'chain');
  const channel = requireParam(query.get('channel'), 'channel');
  const sequence = parseSequence(query.get('sequence'));

  const cycle = await readPacketCycle(pool, chain, channel, sequence);
  if (!cycle) {
    throw new HttpError(
      404,
      'no packet indexed for this chain, channel, and sequence',
      'packet_not_found',
    );
  }
  return cycle;
}

export interface DenomMetaRowResponse {
  denom: string;
  symbol: string;
  decimals: number;
}

/**
 * Decimals for every denomination the registry knows.
 *
 * Served whole and fetched once by the dashboard rather than resolved per
 * amount: the grids format hundreds of rows client-side, and a lookup per row
 * would be a request per row. Roughly 2,500 rows compress to a few tens of
 * kilobytes.
 */
export async function getDenoms(pool: DbPool): Promise<DenomMetaRowResponse[]> {
  const { rows } = await pool.query<DenomMetaRowResponse>(
    'SELECT denom, symbol, decimals FROM denom_registry ORDER BY denom',
  );
  return rows;
}
