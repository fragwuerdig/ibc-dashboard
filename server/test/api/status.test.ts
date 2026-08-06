import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createApiServer } from '../../src/api/server.js';
import { loadConfig } from '../../src/config/env.js';
import { writeCursor, writeProgress } from '../../src/db/cursors.js';
import { recordGap } from '../../src/db/gaps.js';
import { recordProgressSample } from '../../src/db/progress.js';
import type { DbPool } from '../../src/db/pool.js';
import { setupDb, truncateAll, TEST_DATABASE_URL } from '../db/helpers.js';

const pool: DbPool = await setupDb();
const config = loadConfig({ DATABASE_URL: TEST_DATABASE_URL });

let server: Server;
let base: string;

beforeAll(async () => {
  server = createApiServer(pool, config);
  await new Promise<void>((resolve) => server.listen(0, resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
  await pool.end();
});

beforeEach(async () => {
  await truncateAll(pool);
  await pool.query('TRUNCATE progress_samples');
});

async function status() {
  const res = await fetch(`${base}/status`);
  return { code: res.status, body: (await res.json()) as { chains: any[] } };
}

/** Positions one component of a chain: floor, target, and current cursor. */
async function place(
  chainId: string,
  phase: 'capture' | 'derive',
  floor: number,
  target: number,
  at: number,
) {
  await writeProgress(pool, chainId, phase, floor, target);
  await writeCursor(pool, chainId, phase, at);
}

describe('GET /status', () => {
  it('reports both components for a chain', async () => {
    await place('columbus-5', 'capture', 1000, 5000, 5000);
    await place('columbus-5', 'derive', 1000, 5000, 3000);

    const { code, body } = await status();
    expect(code).toBe(200);
    expect(body.chains).toHaveLength(1);

    const chain = body.chains[0];
    expect(chain.chain_id).toBe('columbus-5');
    expect(Number(chain.capture.last_height)).toBe(5000);
    expect(Number(chain.derive.last_height)).toBe(3000);
  });

  it('shows a fully captured chain whose cache is still building', async () => {
    // The state one progress bar could not express: nothing left to fetch,
    // but the dashboard's data is still incomplete.
    await place('columbus-5', 'capture', 1000, 5000, 5000);
    await place('columbus-5', 'derive', 1000, 5000, 2500);

    const chain = (await status()).body.chains[0];
    expect(Number(chain.capture.last_height)).toBe(Number(chain.capture.head_height));
    expect(Number(chain.derive.last_height)).toBeLessThan(Number(chain.derive.head_height));
  });

  it("targets derivation at the capture cursor, not the chain head", async () => {
    await place('columbus-5', 'capture', 1000, 9000, 4000);
    await place('columbus-5', 'derive', 1000, 4000, 4000);

    const chain = (await status()).body.chains[0];
    // Derivation is complete relative to what has been captured, even though
    // the chain head is far ahead.
    expect(Number(chain.derive.head_height)).toBe(4000);
    expect(Number(chain.derive.last_height)).toBe(4000);
    expect(Number(chain.capture.head_height)).toBe(9000);
  });

  it('reports a component that has not started as null', async () => {
    await place('columbus-5', 'capture', 1000, 5000, 2000);

    const chain = (await status()).body.chains[0];
    expect(chain.capture).not.toBeNull();
    expect(chain.derive).toBeNull();
  });

  it('omits a chain with no components at all', async () => {
    await place('columbus-5', 'capture', 1000, 5000, 2000);
    expect((await status()).body.chains.map((c: any) => c.chain_id)).toEqual(['columbus-5']);
  });

  it('computes each estimate from its own component samples', async () => {
    await place('columbus-5', 'capture', 1000, 10_000, 5000);
    await place('columbus-5', 'derive', 1000, 5000, 2000);

    // Capture closing its gap steadily; derivation not moving at all.
    const now = Date.now();
    for (let i = 0; i < 4; i++) {
      await pool.query(
        `INSERT INTO progress_samples (chain_id, component, height, head_height, sampled_at)
         VALUES ('columbus-5', 'capture', $1, 10000, $2), ('columbus-5', 'derive', 2000, 5000, $2)`,
        [2000 + i * 1000, new Date(now - (4 - i) * 200_000)],
      );
    }

    const chain = (await status()).body.chains[0];
    expect(chain.capture.converging).toBe(true);
    // Derivation's own samples show a flat gap, so no estimate is offered
    // rather than borrowing capture's rate.
    expect(chain.derive.converging).toBe(false);
    expect(chain.derive.eta_seconds).toBeNull();
  });

  it('offers no estimate until there are enough samples', async () => {
    await place('columbus-5', 'capture', 1000, 10_000, 5000);
    await recordProgressSample(pool, 'columbus-5', 'capture', 5000, 10_000);

    const chain = (await status()).body.chains[0];
    expect(chain.capture.eta_seconds).toBeNull();
    expect(chain.capture.converging).toBeNull();
  });

  it('reports open gaps once per chain rather than per component', async () => {
    await place('columbus-5', 'capture', 1000, 5000, 5000);
    await place('columbus-5', 'derive', 1000, 5000, 5000);
    await recordGap(pool, 'columbus-5', 2000, 2128, 'nil pointer dereference');

    const chain = (await status()).body.chains[0];
    expect(chain.open_gaps).toBe(1);
    expect(chain.gap_heights).toBe(128);
  });

  it('sorts chains by id so the page order is stable', async () => {
    await place('osmosis-1', 'capture', 1, 2, 2);
    await place('columbus-5', 'capture', 1, 2, 2);
    await place('noble-1', 'capture', 1, 2, 2);

    expect((await status()).body.chains.map((c: any) => c.chain_id)).toEqual([
      'columbus-5',
      'noble-1',
      'osmosis-1',
    ]);
  });

  it('returns an empty list before anything has been indexed', async () => {
    expect((await status()).body).toEqual({ chains: [] });
  });
});
