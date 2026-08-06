import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import type { ChainConfig } from '../../src/config/chains.js';
import { loadConfig } from '../../src/config/env.js';
import { readCursor, writeCursor } from '../../src/db/cursors.js';
import type { DbPool } from '../../src/db/pool.js';
import { runFeeBackfill } from '../../src/ingest/fees.js';
import { backfillChain } from '../../src/ingest/orchestrator.js';
import { RpcClient } from '../../src/rpc/client.js';
import { setupDb, truncateAll, TEST_DATABASE_URL } from '../db/helpers.js';

const pool: DbPool = await setupDb();
const config = loadConfig({ DATABASE_URL: TEST_DATABASE_URL, BACKFILL_WINDOW: '1000' });

const chain = (id: string, floor = 100): ChainConfig => ({
  id: id as ChainConfig['id'],
  rpcUrl: 'https://node.test',
  floorHeight: floor,
  backfillPriority: 0,
  blockTimeSeconds: 6,
});

const attrs = (r: Record<string, string>) => Object.entries(r).map(([key, value]) => ({ key, value }));

/** A relay transaction: one receive leg plus the fee its signer paid. */
function relayTx(hash: string, height: number, sequence: string, fee = '18452874uluna') {
  return {
    hash,
    height: String(height),
    tx_result: {
      code: 0,
      gas_wanted: '200000',
      gas_used: '150000',
      events: [
        { type: 'tx', attributes: attrs({ fee, fee_payer: 'terra1relayer' }) },
        { type: 'message', attributes: attrs({ msg_index: '0', action: '/ibc.core.channel.v1.MsgRecvPacket', sender: 'terra1relayer' }) },
        {
          type: 'recv_packet',
          attributes: attrs({
            msg_index: '0',
            packet_sequence: sequence,
            packet_src_port: 'transfer',
            packet_src_channel: 'channel-1',
            packet_dst_port: 'transfer',
            packet_dst_channel: 'channel-72',
          }),
        },
      ],
    },
  };
}

/** A client-update-only transaction: relayer spend that carries no leg. */
function updateTx(hash: string, height: number, fee = '250uluna') {
  return {
    hash,
    height: String(height),
    tx_result: {
      code: 0,
      events: [
        { type: 'tx', attributes: attrs({ fee, acc_seq: 'terra1relayer/9' }) },
        { type: 'update_client', attributes: attrs({ client_id: '07-tendermint-1' }) },
      ],
    },
  };
}

interface NodeState {
  earliest: number;
  latest: number;
  txsAt?: Record<number, unknown[]>;
}

function stubClient(id: string, state: NodeState, onCall?: (url: URL) => void): RpcClient {
  const fetchImpl = async (input: unknown): Promise<Response> => {
    const url = new URL(String(input));
    onCall?.(url);

    if (url.pathname === '/status') {
      return json({
        node_info: { network: id },
        sync_info: {
          earliest_block_height: String(state.earliest),
          latest_block_height: String(state.latest),
          earliest_block_time: '2026-01-01T00:00:00Z',
          latest_block_time: '2026-08-01T00:00:00Z',
        },
      });
    }

    if (url.pathname === '/tx_search') {
      const query = url.searchParams.get('query') ?? '';
      const min = Number(/tx\.height >= (\d+)/.exec(query)?.[1] ?? 0);
      const max = Number(/tx\.height < (\d+)/.exec(query)?.[1] ?? 0);
      // Every stubbed transaction answers the receive query; the fee walk
      // dedupes by hash across actions exactly as the leg walk does.
      const isRecv = query.includes('MsgRecvPacket');
      const txs = isRecv
        ? Object.entries(state.txsAt ?? {})
            .filter(([h]) => Number(h) >= min && Number(h) < max)
            .flatMap(([, v]) => v)
        : [];
      return json({ total_count: String(txs.length), txs });
    }

    if (url.pathname === '/blockchain') {
      const min = Number(url.searchParams.get('minHeight'));
      const max = Number(url.searchParams.get('maxHeight'));
      return json({
        last_height: String(state.latest),
        block_metas: Array.from({ length: max - min + 1 }, (_, i) => ({
          header: { height: String(min + i), time: '2026-07-01T12:00:00Z' },
        })),
      });
    }

    return new Response('not found', { status: 404 });
  };

  return new RpcClient({
    chainId: id,
    baseUrl: 'https://node.test',
    concurrency: 4,
    maxRetries: 0,
    fetchImpl: fetchImpl as unknown as typeof fetch,
    sleepImpl: async () => undefined,
  });
}

function json(result: unknown): Response {
  return new Response(JSON.stringify({ jsonrpc: '2.0', id: -1, result }), { status: 200 });
}

function deps(chains: ChainConfig[], makeClient: (chain: ChainConfig) => RpcClient, cfg = config) {
  return { chains, config: cfg, pool, makeClient };
}

async function feeTotals() {
  const { rows } = await pool.query(
    `SELECT chain_id, payer, denom, amount::text AS amount, tx_count::int AS tx_count
     FROM daily_relay_fees ORDER BY chain_id, denom`,
  );
  return rows;
}

beforeEach(() => truncateAll(pool));
afterAll(() => pool.end());

describe('runFeeBackfill', () => {
  it('records fees for history the leg phase already covered', async () => {
    const state = {
      earliest: 100,
      latest: 1100,
      txsAt: { 150: [relayTx('AAA', 150, '1')], 900: [relayTx('BBB', 900, '2')] },
    };

    await runFeeBackfill(deps([chain('columbus-5')], () => stubClient('columbus-5', state)));

    expect(await feeTotals()).toEqual([
      {
        chain_id: 'columbus-5',
        payer: 'terra1relayer',
        denom: 'uluna',
        amount: '36905748',
        tx_count: 2,
      },
    ]);
  });

  it('captures a client-update transaction that carries no leg', async () => {
    const state = { earliest: 100, latest: 1100, txsAt: { 200: [updateTx('UPD', 200)] } };

    await runFeeBackfill(deps([chain('columbus-5')], () => stubClient('columbus-5', state)));

    const totals = await feeTotals();
    expect(totals).toHaveLength(1);
    expect(totals[0]).toMatchObject({ amount: '250', tx_count: 1 });

    // It is spend, not a relay -- no leg should have been written.
    const { rows } = await pool.query('SELECT COUNT(*)::int AS n FROM relay_legs');
    expect(rows[0].n).toBe(0);
  });

  it('writes no legs, sends, or transfers', async () => {
    const state = { earliest: 100, latest: 1100, txsAt: { 150: [relayTx('AAA', 150, '1')] } };
    await runFeeBackfill(deps([chain('columbus-5')], () => stubClient('columbus-5', state)));

    const { rows } = await pool.query(
      `SELECT (SELECT COUNT(*) FROM relay_legs)::int    AS legs,
              (SELECT COUNT(*) FROM packet_sends)::int  AS sends,
              (SELECT COUNT(*) FROM transfers)::int     AS transfers,
              (SELECT COUNT(*) FROM relay_txs)::int     AS fees`,
    );
    expect(rows[0]).toEqual({ legs: 0, sends: 0, transfers: 0, fees: 1 });
  });

  it('advances only its own cursor, leaving the leg cursor untouched', async () => {
    const state = { earliest: 100, latest: 1100, txsAt: { 150: [relayTx('AAA', 150, '1')] } };

    await writeCursor(pool, 'columbus-5', 'backfill', 600);
    await runFeeBackfill(deps([chain('columbus-5')], () => stubClient('columbus-5', state)));

    expect(await readCursor(pool, 'columbus-5', 'fees')).toBe(1100);
    expect(await readCursor(pool, 'columbus-5', 'backfill')).toBe(600);
  });

  it('resumes from its committed cursor rather than restarting', async () => {
    const state = { earliest: 100, latest: 2100, txsAt: { 150: [relayTx('AAA', 150, '1')] } };

    const partial = loadConfig({
      DATABASE_URL: TEST_DATABASE_URL,
      BACKFILL_WINDOW: '1000',
      BACKFILL_STOP_HEIGHT: '1100',
    });
    await runFeeBackfill(deps([chain('columbus-5')], () => stubClient('columbus-5', state), partial));
    expect(await readCursor(pool, 'columbus-5', 'fees')).toBe(1100);

    const froms: number[] = [];
    await runFeeBackfill(
      deps([chain('columbus-5')], () =>
        stubClient('columbus-5', state, (url) => {
          if (url.pathname === '/tx_search') {
            froms.push(Number(/>= (\d+)/.exec(url.searchParams.get('query') ?? '')?.[1]));
          }
        }),
      ),
    );

    expect(froms.length).toBeGreaterThan(0);
    expect(Math.min(...froms)).toBeGreaterThanOrEqual(1100);
    expect(await readCursor(pool, 'columbus-5', 'fees')).toBe(2100);
  });

  it('leaves totals unchanged when re-run over the same range', async () => {
    const state = { earliest: 100, latest: 1100, txsAt: { 150: [relayTx('AAA', 150, '1')] } };
    const run = () => runFeeBackfill(deps([chain('columbus-5')], () => stubClient('columbus-5', state)));

    await run();
    const first = await feeTotals();
    await pool.query("DELETE FROM chain_cursors WHERE phase = 'fees'");
    await run();

    expect(await feeTotals()).toEqual(first);
  });

  it('does not double-count fees already captured by live leg ingestion', async () => {
    const state = { earliest: 100, latest: 1100, txsAt: { 150: [relayTx('AAA', 150, '1')] } };

    // The leg phase captures fees as it goes; the recovery pass then walks the
    // same range and must add nothing.
    await backfillChain(chain('columbus-5'), stubClient('columbus-5', state), {
      chains: [],
      config,
      pool,
    });
    const afterLegs = await feeTotals();
    expect(afterLegs).toHaveLength(1);

    await runFeeBackfill(deps([chain('columbus-5')], () => stubClient('columbus-5', state)));
    expect(await feeTotals()).toEqual(afterLegs);
  });

  it('keeps healthy chains progressing when one node is down', async () => {
    const good = { earliest: 100, latest: 1100, txsAt: { 150: [relayTx('AAA', 150, '1')] } };

    const outcomes = await runFeeBackfill(
      deps([chain('columbus-5'), chain('osmosis-1')], (c) =>
        c.id === 'osmosis-1'
          ? new RpcClient({
              chainId: c.id,
              baseUrl: 'https://node.test',
              concurrency: 1,
              maxRetries: 0,
              fetchImpl: (async () => new Response('down', { status: 503 })) as unknown as typeof fetch,
              sleepImpl: async () => undefined,
            })
          : stubClient('columbus-5', good),
      ),
    );

    expect(outcomes.find((o) => o.chainId === 'columbus-5')?.status).toBe('complete');
    expect(outcomes.find((o) => o.chainId === 'osmosis-1')?.status).toBe('failed');
    expect(await readCursor(pool, 'columbus-5', 'fees')).toBe(1100);
  });

  it('records no progress samples, which belong to the backfill phase', async () => {
    // progress_samples has no phase column and feeds the /status catch-up
    // estimate. A distinct chain id scopes the assertion, since the table is
    // not truncated between tests and other suites write to it concurrently.
    const id = 'fee-phase-sampling-check';
    const state = { earliest: 100, latest: 1100, txsAt: { 150: [relayTx('AAA', 150, '1')] } };
    await runFeeBackfill(deps([chain(id)], () => stubClient(id, state)));

    const { rows } = await pool.query('SELECT COUNT(*)::int AS n FROM progress_samples WHERE chain_id = $1', [id]);
    expect(rows[0].n).toBe(0);
    expect(await readCursor(pool, id, 'fees')).toBe(1100);
  });

  it('commits the cursor across windows with no relayer activity', async () => {
    await runFeeBackfill(
      deps([chain('columbus-5')], () => stubClient('columbus-5', { earliest: 100, latest: 4100 })),
    );

    expect(await readCursor(pool, 'columbus-5', 'fees')).toBe(4100);
    expect(await feeTotals()).toHaveLength(0);
  });
});
