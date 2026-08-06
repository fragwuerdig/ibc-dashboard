import { createServer, type Server } from 'node:http';
import type { AppConfig } from '../config/env.js';
import type { DbPool } from '../db/pool.js';
import { logger } from '../log.js';
import {
  getAmountTxs,
  getBinnedFees,
  getBinnedTxs,
  getFeeTotals,
  getRelayTxs,
  getTransfers,
} from './routes.js';

type Handler = (pool: DbPool, query: URLSearchParams) => Promise<unknown>;

const ROUTES: Record<string, Handler> = {
  '/api/v1/transfers': getTransfers,
  '/api/v1/relay_txs': getRelayTxs,
  '/api/v1/binned_txs': getBinnedTxs,
  '/api/v1/amount_txs': getAmountTxs,
  '/api/v1/fee_totals': getFeeTotals,
  '/api/v1/binned_fees': getBinnedFees,
};

/**
 * Five GET routes over Postgres. Node's own http server covers this without a
 * framework dependency in the runtime image.
 */
export function createApiServer(pool: DbPool, config: AppConfig): Server {
  return createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://localhost');

    res.setHeader('Access-Control-Allow-Origin', config.corsOrigin);
    res.setHeader('Access-Control-Allow-Methods', 'GET, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type');

    if (req.method === 'OPTIONS') {
      res.writeHead(204).end();
      return;
    }

    if (req.method !== 'GET' && req.method !== 'HEAD') {
      send(res, 405, { error: 'method not allowed' });
      return;
    }

    // Outside /api/v1 so it is not mistaken for contract surface.
    if (url.pathname === '/health') {
      pool
        .query('SELECT 1')
        .then(() => send(res, 200, { status: 'ok' }))
        .catch((error: unknown) => {
          logger.warn('health check failed', { error: String(error) });
          send(res, 503, { status: 'degraded' });
        });
      return;
    }

    // Ingestion liveness. /health only proves the database answers, which is
    // exactly why a dead indexer went unnoticed; this exposes per-chain
    // progress age and any recorded gaps so a stall is visible.
    if (url.pathname === '/status') {
      ingestionStatus(pool)
        .then((body) => send(res, 200, body))
        .catch((error: unknown) => {
          logger.error('status failed', { error: String(error) });
          send(res, 500, { error: 'internal error' });
        });
      return;
    }

    const handler = ROUTES[url.pathname];
    if (!handler) {
      send(res, 404, { error: 'not found' });
      return;
    }

    handler(pool, url.searchParams)
      .then((body) => send(res, 200, body))
      .catch((error: unknown) => {
        logger.error('request failed', {
          path: url.pathname,
          query: url.search,
          error: error instanceof Error ? error.stack : String(error),
        });
        send(res, 500, { error: 'internal error' });
      });
  });
}

interface ChainStatus {
  chain_id: string;
  floor_height: string | null;
  last_height: string;
  head_height: string | null;
  indexed_through: string | null;
  updated_at: string;
  age_seconds: number;
  open_gaps: number;
  gap_heights: number;
  /** Seconds until the chain reaches head at the recently observed rate.
   *  Null when there is not enough history yet, or when the gap is not
   *  closing at all. */
  eta_seconds: number | null;
  /** False when the gap is flat or widening, which no estimate can express. */
  converging: boolean | null;
}

/**
 * Per-chain ingestion progress, entirely from Postgres.
 *
 * The coverage bounds are written by the indexer rather than looked up here:
 * nothing on the read path may touch an RPC node.
 *
 * `indexed_through` is the timestamp of the newest leg on the chain, which is
 * the honest answer to "how current is this data" -- the cursor height alone
 * does not tell a reader what date they are looking at.
 */
async function ingestionStatus(pool: DbPool): Promise<{ chains: ChainStatus[] }> {
  const { rows } = await pool.query<ChainStatus>(
    `WITH rate AS (
       -- How fast the gap between cursor and head is closing, measured over
       -- recent samples. The head moves too, so the rate of the *gap* is the
       -- only figure an estimate can be built on.
       SELECT chain_id,
              COUNT(*) AS samples,
              EXTRACT(EPOCH FROM (MAX(sampled_at) - MIN(sampled_at))) AS span_seconds,
              (
                (MIN(head_height - height) FILTER (WHERE sampled_at = min_at))
                - (MIN(head_height - height) FILTER (WHERE sampled_at = max_at))
              ) AS gap_closed
       FROM (
         SELECT s.*,
                MIN(sampled_at) OVER (PARTITION BY chain_id) AS min_at,
                MAX(sampled_at) OVER (PARTITION BY chain_id) AS max_at
         FROM progress_samples s
         WHERE sampled_at > now() - INTERVAL '45 minutes'
       ) w
       GROUP BY chain_id
     )
     SELECT c.chain_id,
            c.floor_height,
            c.last_height,
            c.head_height,
            (
              SELECT MAX(l.time) FROM relay_legs l WHERE l.chain_id = c.chain_id
            ) AS indexed_through,
            c.updated_at,
            EXTRACT(EPOCH FROM (now() - c.updated_at))::int AS age_seconds,
            COALESCE(g.open_gaps, 0)::int   AS open_gaps,
            COALESCE(g.gap_heights, 0)::int AS gap_heights,
            CASE
              WHEN r.samples IS NULL OR r.samples < 3 OR r.span_seconds < 120 THEN NULL
              ELSE r.gap_closed > 0
            END AS converging,
            CASE
              WHEN r.samples IS NULL OR r.samples < 3 OR r.span_seconds < 120 THEN NULL
              WHEN r.gap_closed <= 0 THEN NULL
              ELSE ((c.head_height - c.last_height)
                    / (r.gap_closed / r.span_seconds))::bigint
            END AS eta_seconds
     FROM chain_cursors c
     LEFT JOIN (
       SELECT chain_id, COUNT(*) AS open_gaps, SUM(to_height - from_height) AS gap_heights
       FROM ingest_gaps WHERE resolved_at IS NULL GROUP BY chain_id
     ) g ON g.chain_id = c.chain_id
     LEFT JOIN rate r ON r.chain_id = c.chain_id
     WHERE c.phase = 'backfill'
     ORDER BY c.chain_id`,
  );
  return { chains: rows.map((row) => ({ ...row, eta_seconds: row.eta_seconds === null ? null : Number(row.eta_seconds) })) };
}

function send(res: import('node:http').ServerResponse, status: number, body: unknown): void {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(payload),
  });
  res.end(payload);
}

export function startApi(pool: DbPool, config: AppConfig): Server {
  const server = createApiServer(pool, config);
  server.listen(config.port, config.host, () =>
    logger.info('api listening', { host: config.host, port: config.port }),
  );
  return server;
}
