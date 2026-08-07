import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { readCursor, writeCursor } from '../../src/db/cursors.js';
import { recordProgressSample } from '../../src/db/progress.js';
import { parseArgs, resetDerive } from '../../src/db/rederive.js';
import type { DbPool } from '../../src/db/pool.js';
import { setupDb, truncateAll } from './helpers.js';

const pool: DbPool = await setupDb();

const CONFIGURED = ['columbus-5', 'osmosis-1', 'axelar-dojo-1', 'noble-1'];

beforeEach(() => truncateAll(pool));
afterAll(() => pool.end());

describe('resetDerive', () => {
  it('sends a chain back to the start of the archive', async () => {
    await writeCursor(pool, 'columbus-5', 'derive', 25_000_000);

    const [result] = await resetDerive(pool, ['columbus-5']);

    expect(result).toEqual({
      chainId: 'columbus-5',
      previousHeight: 25_000_000,
      fromHeight: null,
    });
    // A missing cursor is how derivation is told to begin at the first
    // archived segment; zero would read as a position before it.
    expect(await readCursor(pool, 'columbus-5', 'derive')).toBeNull();
  });

  it('resumes from a height when one is given', async () => {
    await writeCursor(pool, 'columbus-5', 'derive', 25_000_000);

    await resetDerive(pool, ['columbus-5'], 24_000_000);

    expect(await readCursor(pool, 'columbus-5', 'derive')).toBe(24_000_000);
  });

  it('never touches capture', async () => {
    // Resetting capture would send the ingester back to nodes for history they
    // have pruned, which is unrecoverable rather than merely slow.
    await writeCursor(pool, 'columbus-5', 'capture', 25_500_000);
    await writeCursor(pool, 'columbus-5', 'derive', 25_000_000);

    await resetDerive(pool, ['columbus-5']);

    expect(await readCursor(pool, 'columbus-5', 'capture')).toBe(25_500_000);
  });

  it('leaves other chains alone', async () => {
    await writeCursor(pool, 'columbus-5', 'derive', 25_000_000);
    await writeCursor(pool, 'osmosis-1', 'derive', 31_000_000);

    await resetDerive(pool, ['columbus-5']);

    expect(await readCursor(pool, 'osmosis-1', 'derive')).toBe(31_000_000);
  });

  it('resets several chains in one call', async () => {
    await writeCursor(pool, 'columbus-5', 'derive', 25_000_000);
    await writeCursor(pool, 'osmosis-1', 'derive', 31_000_000);

    const results = await resetDerive(pool, ['columbus-5', 'osmosis-1']);

    expect(results.map((r) => r.chainId)).toEqual(['columbus-5', 'osmosis-1']);
    expect(await readCursor(pool, 'columbus-5', 'derive')).toBeNull();
    expect(await readCursor(pool, 'osmosis-1', 'derive')).toBeNull();
  });

  it('discards the throughput samples of the run it replaces', async () => {
    // /status estimates throughput from how fast a component's gap is closing.
    // Samples taken before a reset describe a cursor that was nearly caught up;
    // left in place, the window reads as a gap that suddenly exploded, and a
    // replay making fast progress reports itself as falling behind.
    await recordProgressSample(pool, 'columbus-5', 'derive', 25_000_000, 25_000_100);
    await recordProgressSample(pool, 'columbus-5', 'capture', 25_000_100, 25_000_100);
    await recordProgressSample(pool, 'osmosis-1', 'derive', 31_000_000, 31_000_050);

    await resetDerive(pool, ['columbus-5']);

    const { rows } = await pool.query<{ chain_id: string; component: string }>(
      'SELECT chain_id, component FROM progress_samples ORDER BY chain_id, component',
    );
    // Only this chain's derive series goes. Capture is untouched, and so is
    // every other chain.
    expect(rows).toEqual([
      { chain_id: 'columbus-5', component: 'capture' },
      { chain_id: 'osmosis-1', component: 'derive' },
    ]);
  });

  it('reports a chain that had not started deriving', async () => {
    const [result] = await resetDerive(pool, ['columbus-5']);
    expect(result!.previousHeight).toBeNull();
  });
});

describe('parseArgs', () => {
  it('takes one chain', () => {
    expect(parseArgs(['columbus-5'], CONFIGURED)).toEqual({
      chainIds: ['columbus-5'],
      fromHeight: undefined,
    });
  });

  it('takes several chains with a height', () => {
    expect(parseArgs(['columbus-5', 'osmosis-1', '--from', '25000000'], CONFIGURED)).toEqual({
      chainIds: ['columbus-5', 'osmosis-1'],
      fromHeight: 25_000_000,
    });
  });

  it('expands --all to every configured chain', () => {
    expect(parseArgs(['--all'], CONFIGURED).chainIds).toEqual(CONFIGURED);
  });

  it('rejects a chain that is not configured', () => {
    // A typo that quietly resets nothing reads as a replay that found nothing
    // to do, which is the wrong conclusion to hand someone.
    expect(() => parseArgs(['columbus5'], CONFIGURED)).toThrow(/unknown chain/);
  });

  it('rejects naming chains alongside --all', () => {
    expect(() => parseArgs(['--all', 'columbus-5'], CONFIGURED)).toThrow(/takes no chain/);
  });

  it('rejects an empty invocation', () => {
    expect(() => parseArgs([], CONFIGURED)).toThrow(/at least one chain/);
  });

  it('rejects a non-numeric or negative height', () => {
    expect(() => parseArgs(['columbus-5', '--from', 'soon'], CONFIGURED)).toThrow(/--from/);
    expect(() => parseArgs(['columbus-5', '--from', '-5'], CONFIGURED)).toThrow(/--from/);
  });

  it('rejects an unknown option', () => {
    expect(() => parseArgs(['columbus-5', '--force'], CONFIGURED)).toThrow(/unknown option/);
  });
});
