import { createWriteStream } from 'node:fs';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { createGzip } from 'node:zlib';
import { Readable } from 'node:stream';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { ArchiveReadError, listSegments, readSegment } from '../../src/archive/reader.js';
import { openSegment, type ArchiveRecord } from '../../src/archive/writer.js';
import { partialPath, segmentPath, type HeightRange } from '../../src/archive/paths.js';
import { txSchema } from '../../src/rpc/schemas.js';

let root: string;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'ibc-reader-'));
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

const record = (hash: string, height: number): ArchiveRecord => ({
  chainId: 'columbus-5',
  tx: txSchema.parse({ hash, height: String(height), tx_result: { code: 0, events: [] } }),
  time: '2026-07-01T12:00:00.000Z',
});

async function write(range: HeightRange, hashes: string[]) {
  const segment = await openSegment(root, 'columbus-5', range);
  for (const hash of hashes) segment.write(record(hash, range.minHeight));
  await segment.commit();
}

async function collect(range: HeightRange): Promise<ArchiveRecord[]> {
  const out: ArchiveRecord[] = [];
  for await (const r of readSegment(root, 'columbus-5', range)) out.push(r);
  return out;
}

/** Writes a gzipped file directly, bypassing the writer's validation. */
async function writeRaw(range: HeightRange, body: string, partial = false) {
  await mkdir(join(root, 'columbus-5'), { recursive: true });
  const path = partial
    ? partialPath(root, 'columbus-5', range)
    : segmentPath(root, 'columbus-5', range);
  await pipeline(Readable.from([body]), createGzip(), createWriteStream(path));
}

describe('listSegments', () => {
  it('returns segments in height order regardless of listing order', async () => {
    await write({ minHeight: 3000, maxHeight: 4000 }, ['C']);
    await write({ minHeight: 1000, maxHeight: 2000 }, ['A']);
    await write({ minHeight: 2000, maxHeight: 3000 }, ['B']);

    expect((await listSegments(root, 'columbus-5')).map((r) => r.minHeight)).toEqual([
      1000, 2000, 3000,
    ]);
  });

  it('ignores a partial left by an interrupted write', async () => {
    await write({ minHeight: 1000, maxHeight: 2000 }, ['A']);
    await writeRaw({ minHeight: 2000, maxHeight: 3000 }, '', true);

    expect(await listSegments(root, 'columbus-5')).toEqual([{ minHeight: 1000, maxHeight: 2000 }]);
  });

  it('ignores files that are not segments', async () => {
    await write({ minHeight: 1000, maxHeight: 2000 }, ['A']);
    await writeFile(join(root, 'columbus-5', 'NOTES.md'), 'hello');

    expect(await listSegments(root, 'columbus-5')).toHaveLength(1);
  });

  it('treats a chain with nothing captured as no segments, not an error', async () => {
    await expect(listSegments(root, 'osmosis-1')).resolves.toEqual([]);
  });

  it('reports a hole between segments by leaving the ranges non-contiguous', async () => {
    // Derivation needs to see the hole to decide whether capture has not
    // reached it or a gap was recorded there.
    await write({ minHeight: 1000, maxHeight: 2000 }, ['A']);
    await write({ minHeight: 3000, maxHeight: 4000 }, ['B']);

    const ranges = await listSegments(root, 'columbus-5');
    expect(ranges[0]!.maxHeight).not.toBe(ranges[1]!.minHeight);
  });
});

describe('readSegment', () => {
  const range = { minHeight: 1000, maxHeight: 2000 };

  it('streams every record in the order it was written', async () => {
    await write(range, ['A', 'B', 'C']);
    expect((await collect(range)).map((r) => r.tx.hash)).toEqual(['A', 'B', 'C']);
  });

  it('yields nothing for a committed empty segment', async () => {
    await write(range, []);
    expect(await collect(range)).toEqual([]);
  });

  it('round-trips the block time and chain', async () => {
    await write(range, ['A']);
    const [only] = await collect(range);
    expect(only).toMatchObject({ chainId: 'columbus-5', time: '2026-07-01T12:00:00.000Z' });
  });

  it('fails on a line that is not JSON rather than skipping it', async () => {
    await writeRaw(range, '{"chainId":"columbus-5"\n');
    await expect(collect(range)).rejects.toBeInstanceOf(ArchiveReadError);
  });

  it('fails on a line that is JSON but not an archive record', async () => {
    // A truncated or corrupted record must not decode into a row of nulls
    // that silently replaces good data.
    await writeRaw(range, JSON.stringify({ chainId: 'columbus-5', time: 'now' }) + '\n');
    await expect(collect(range)).rejects.toBeInstanceOf(ArchiveReadError);
  });

  it('names the offending line when it fails', async () => {
    await writeRaw(range, `${JSON.stringify(record('A', 1500))}\nnot json\n`);
    await expect(collect(range)).rejects.toThrow(/line 2/);
  });

  it('tolerates a trailing newline', async () => {
    await writeRaw(range, `${JSON.stringify(record('A', 1500))}\n\n`);
    expect(await collect(range)).toHaveLength(1);
  });
});
