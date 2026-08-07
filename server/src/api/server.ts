import { createServer, type Server } from 'node:http';
import type { AppConfig } from '../config/env.js';
import type { DbPool } from '../db/pool.js';
import { logger } from '../log.js';
import { HttpError } from './params.js';
import {
  getAmountTxs,
  getBinnedFees,
  getBinnedTxs,
  getDenoms,
  getFeeTotals,
  getPacket,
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
  '/api/v1/packet': getPacket,
  '/api/v1/denoms': getDenoms,
};

/**
 * Eight GET routes over Postgres. Node's own http server covers this without a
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
        // A status the handler chose is an answer, not a failure: logging it as
        // an error would make a mistyped URL look like a broken server.
        if (error instanceof HttpError) {
          send(res, error.status, {
            error: error.message,
            ...(error.code ? { code: error.code } : {}),
          });
          return;
        }
        logger.error('request failed', {
          path: url.pathname,
          query: url.search,
          error: error instanceof Error ? error.stack : String(error),
        });
        send(res, 500, { error: 'internal error' });
      });
  });
}

/** One catch-up component of a chain: capture or derive. */
interface ComponentStatus {
  last_height: string;
  floor_height: string | null;
  head_height: string | null;
  updated_at: string | null;
  age_seconds: number | null;
  /** Seconds until this component reaches its own target at the recently
   *  observed rate. Null when there is not enough history, or when the gap is
   *  not closing at all. */
  eta_seconds: number | null;
  /** False when the gap is flat or widening, which no estimate can express. */
  converging: boolean | null;
}

interface ChainStatus {
  chain_id: string;
  /** Timestamp of the newest derived leg -- the honest answer to "how current
   *  is the data this dashboard is showing", which follows derivation rather
   *  than capture. */
  indexed_through: string | null;
  open_gaps: number;
  gap_heights: number;
  /** Walks the node and archives what it finds. Its target is the chain head. */
  capture: ComponentStatus | null;
  /** Rebuilds Postgres from the archive. Its target is the capture cursor, so
   *  it can be complete while capture is still running, and vice versa. */
  derive: ComponentStatus | null;
}

interface ComponentRow extends ComponentStatus {
  chain_id: string;
  phase: string;
}

/**
 * Per-chain ingestion progress, entirely from Postgres.
 *
 * Two components per chain, each with its own cursor, bounds, and estimate.
 * Rates are computed per component: capture and derive advance at different
 * speeds and one routinely trails the other, so a single series interleaving
 * both would describe neither.
 *
 * The coverage bounds are written by the indexer rather than looked up here:
 * nothing on the read path may touch an RPC node.
 */
async function ingestionStatus(pool: DbPool): Promise<{ chains: ChainStatus[] }> {
  const { rows } = await pool.query<ComponentRow>(
    `WITH rate AS (
       -- How fast each component's gap to its own target is closing. The
       -- target moves too, so the rate of the *gap* is the only figure an
       -- estimate can be built on.
       SELECT chain_id,
              component,
              COUNT(*) AS samples,
              EXTRACT(EPOCH FROM (MAX(sampled_at) - MIN(sampled_at))) AS span_seconds,
              (
                (MIN(head_height - height) FILTER (WHERE sampled_at = min_at))
                - (MIN(head_height - height) FILTER (WHERE sampled_at = max_at))
              ) AS gap_closed
       FROM (
         SELECT s.*,
                MIN(sampled_at) OVER (PARTITION BY chain_id, component) AS min_at,
                MAX(sampled_at) OVER (PARTITION BY chain_id, component) AS max_at
         FROM progress_samples s
         WHERE sampled_at > now() - INTERVAL '45 minutes'
       ) w
       GROUP BY chain_id, component
     )
     SELECT c.chain_id,
            c.phase,
            c.last_height,
            c.floor_height,
            c.head_height,
            c.updated_at,
            EXTRACT(EPOCH FROM (now() - c.updated_at))::int AS age_seconds,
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
     LEFT JOIN rate r ON r.chain_id = c.chain_id AND r.component = c.phase
     WHERE c.phase IN ('capture', 'derive')
     ORDER BY c.chain_id, c.phase`,
  );

  const extra = await pool.query<{ chain_id: string; indexed_through: string | null; open_gaps: number; gap_heights: number }>(
    `SELECT c.chain_id,
            (SELECT MAX(l.time) FROM relay_legs l WHERE l.chain_id = c.chain_id) AS indexed_through,
            COALESCE(g.open_gaps, 0)::int   AS open_gaps,
            COALESCE(g.gap_heights, 0)::int AS gap_heights
     FROM (SELECT DISTINCT chain_id FROM chain_cursors) c
     LEFT JOIN (
       SELECT chain_id, COUNT(*) AS open_gaps, SUM(to_height - from_height) AS gap_heights
       FROM ingest_gaps WHERE resolved_at IS NULL GROUP BY chain_id
     ) g ON g.chain_id = c.chain_id`,
  );

  const byChain = new Map<string, ChainStatus>();
  for (const row of extra.rows) {
    byChain.set(row.chain_id, {
      chain_id: row.chain_id,
      indexed_through: row.indexed_through,
      open_gaps: row.open_gaps,
      gap_heights: row.gap_heights,
      capture: null,
      derive: null,
    });
  }

  for (const row of rows) {
    const chain = byChain.get(row.chain_id);
    if (!chain) continue;
    const component: ComponentStatus = {
      last_height: row.last_height,
      floor_height: row.floor_height,
      head_height: row.head_height,
      updated_at: row.updated_at,
      age_seconds: row.age_seconds === null ? null : Number(row.age_seconds),
      eta_seconds: row.eta_seconds === null ? null : Number(row.eta_seconds),
      converging: row.converging,
    };
    if (row.phase === 'capture') chain.capture = component;
    if (row.phase === 'derive') chain.derive = component;
  }

  // A chain with no component rows at all has not started; it is omitted
  // rather than reported as a chain stuck at zero.
  return {
    chains: [...byChain.values()]
      .filter((chain) => chain.capture !== null || chain.derive !== null)
      .sort((a, b) => a.chain_id.localeCompare(b.chain_id)),
  };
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
