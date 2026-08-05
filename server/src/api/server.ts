import { createServer, type Server } from 'node:http';
import type { AppConfig } from '../config/env.js';
import type { DbPool } from '../db/pool.js';
import { logger } from '../log.js';
import { getAmountTxs, getBinnedTxs, getRelayTxs, getTransfers } from './routes.js';

type Handler = (pool: DbPool, query: URLSearchParams) => Promise<unknown>;

const ROUTES: Record<string, Handler> = {
  '/api/v1/transfers': getTransfers,
  '/api/v1/relay_txs': getRelayTxs,
  '/api/v1/binned_txs': getBinnedTxs,
  '/api/v1/amount_txs': getAmountTxs,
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
  server.listen(config.port, () => logger.info('api listening', { port: config.port }));
  return server;
}
