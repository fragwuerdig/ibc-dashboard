import { createReadStream, existsSync } from 'node:fs';
import { mkdtemp, readdir, rm, chmod, mkdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createGunzip } from 'node:zlib';
import { text } from 'node:stream/consumers';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  ArchiveWriteError,
  ensureArchiveWritable,
  openSegment,
  type ArchiveRecord,
} from '../../src/archive/writer.js';
import { parseSegmentName, segmentName, segmentPath } from '../../src/archive/paths.js';
import { txSchema } from '../../src/rpc/schemas.js';

let root: string;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'ibc-archive-'));
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

const tx = (hash: string, height: number) =>
  txSchema.parse({
    hash,
    height: String(height),
    tx_result: { code: 0, events: [{ type: 'tx', attributes: [{ key: 'fee', value: '1uluna' }] }] },
  });

const record = (hash: string, height: number): ArchiveRecord => ({
  chainId: 'columbus-5',
  tx: tx(hash, height),
  time: '2026-07-01T12:00:00.000Z',
});

async function readSegment(chainId: string, range: { minHeight: number; maxHeight: number }) {
  const body = await text(createReadStream(segmentPath(root, chainId, range)).pipe(createGunzip()));
  return body
    .split('\n')
    .filter((line) => line.length > 0)
    .map((line) => JSON.parse(line) as ArchiveRecord);
}

describe('segment naming', () => {
  it('round-trips a height range through the filename', () => {
    const range = { minHeight: 22_883_439, maxHeight: 22_893_439 };
    expect(parseSegmentName(segmentName(range))).toEqual(range);
  });

  it('sorts lexically in numeric order across a digit-width boundary', () => {
    // Without zero-padding a listing puts 10000 before 9000 and the reader
    // hands derivation its ranges out of order.
    const names = [
      segmentName({ minHeight: 9_000, maxHeight: 10_000 }),
      segmentName({ minHeight: 10_000, maxHeight: 11_000 }),
      segmentName({ minHeight: 900, maxHeight: 9_000 }),
    ];
    expect([...names].sort()).toEqual([names[2], names[0], names[1]]);
  });

  it('rejects a name that is not a committed segment', () => {
    expect(parseSegmentName('README.md')).toBeNull();
    expect(parseSegmentName('0000000000900-0000000009000.ndjson.gz.partial')).toBeNull();
    expect(parseSegmentName('notaheight-alsonot.ndjson.gz')).toBeNull();
  });

  it('rejects a range whose end precedes its start', () => {
    expect(parseSegmentName('0000000009000-0000000000900.ndjson.gz')).toBeNull();
  });
});

describe('openSegment', () => {
  const range = { minHeight: 1000, maxHeight: 2000 };

  it('commits a segment at the expected path', async () => {
    const segment = await openSegment(root, 'columbus-5', range);
    segment.write(record('AAA', 1500));
    await segment.commit();

    expect(existsSync(segmentPath(root, 'columbus-5', range))).toBe(true);
    expect(await readdir(join(root, 'columbus-5'))).toEqual([segmentName(range)]);
  });

  it('round-trips records including the block time', async () => {
    const segment = await openSegment(root, 'columbus-5', range);
    segment.write(record('AAA', 1500));
    segment.write(record('BBB', 1600));
    await segment.commit();

    const records = await readSegment('columbus-5', range);
    expect(records).toHaveLength(2);
    expect(records[0]).toMatchObject({ chainId: 'columbus-5', time: '2026-07-01T12:00:00.000Z' });
    expect(records[0]!.tx.hash).toBe('AAA');
    expect(records[0]!.tx.tx_result.events[0]!.attributes[0]).toEqual({
      key: 'fee',
      value: '1uluna',
    });
  });

  it('leaves nothing at the final path when a segment is aborted', async () => {
    const segment = await openSegment(root, 'columbus-5', range);
    segment.write(record('AAA', 1500));
    await segment.abort();

    expect(existsSync(segmentPath(root, 'columbus-5', range))).toBe(false);
    expect(await readdir(join(root, 'columbus-5'))).toEqual([]);
  });

  it('writes an empty segment rather than no file for a quiet range', async () => {
    // "Captured and quiet" must be distinguishable from "not captured", or
    // derivation cannot tell a gap from an empty stretch of chain.
    const segment = await openSegment(root, 'columbus-5', range);
    await segment.commit();

    expect(existsSync(segmentPath(root, 'columbus-5', range))).toBe(true);
    expect(await readSegment('columbus-5', range)).toEqual([]);
  });

  it('replaces an existing segment rather than appending to it', async () => {
    const first = await openSegment(root, 'columbus-5', range);
    first.write(record('AAA', 1500));
    first.write(record('BBB', 1600));
    await first.commit();

    const second = await openSegment(root, 'columbus-5', range);
    second.write(record('CCC', 1700));
    await second.commit();

    const records = await readSegment('columbus-5', range);
    expect(records.map((r) => r.tx.hash)).toEqual(['CCC']);
  });

  it('keeps segments for different chains apart', async () => {
    for (const chain of ['columbus-5', 'osmosis-1']) {
      const segment = await openSegment(root, chain, range);
      segment.write({ ...record('AAA', 1500), chainId: chain });
      await segment.commit();
    }

    expect(await readdir(join(root, 'columbus-5'))).toEqual([segmentName(range)]);
    expect(await readdir(join(root, 'osmosis-1'))).toEqual([segmentName(range)]);
  });

  it('fails rather than reporting success when the directory cannot be created', async () => {
    const readOnly = join(root, 'locked');
    await mkdir(readOnly);
    await chmod(readOnly, 0o500);

    await expect(openSegment(readOnly, 'columbus-5', range)).rejects.toBeInstanceOf(
      ArchiveWriteError,
    );

    await chmod(readOnly, 0o700);
  });
});

describe('ensureArchiveWritable', () => {
  it('accepts a writable directory and creates it when absent', async () => {
    await expect(ensureArchiveWritable(join(root, 'nested', 'archive'))).resolves.toBeUndefined();
  });

  it('rejects a directory that cannot be written', async () => {
    const readOnly = join(root, 'locked');
    await mkdir(readOnly);
    await chmod(readOnly, 0o500);

    await expect(ensureArchiveWritable(join(readOnly, 'archive'))).rejects.toBeInstanceOf(
      ArchiveWriteError,
    );

    await chmod(readOnly, 0o700);
  });
});
