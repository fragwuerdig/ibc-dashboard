import { createWriteStream } from 'node:fs';
import { mkdir, rename, rm, writeFile, unlink } from 'node:fs/promises';
import { join } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { createGzip } from 'node:zlib';
import { PassThrough } from 'node:stream';
import type { RpcTx } from '../rpc/schemas.js';
import { chainDir, partialPath, segmentPath, type HeightRange } from './paths.js';

/**
 * Writes raw transactions to the archive.
 *
 * The archive is the source of truth: everything Postgres holds is derived
 * from it, so a future question about a field nobody thought to extract is a
 * local re-derive rather than a re-crawl of history the nodes have since
 * pruned.
 *
 * Records carry the block time because `tx_search` does not. Times come from a
 * separate `/blockchain` call, and derivation runs with no network at all -- a
 * segment without times would force derivation back online and defeat the
 * point.
 */

export interface ArchiveRecord {
  chainId: string;
  /** As the node returned it, unmodified. */
  tx: RpcTx;
  /** ISO 8601. The block time of the height this transaction landed in. */
  time: string;
}

export class ArchiveWriteError extends Error {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = 'ArchiveWriteError';
  }
}

/**
 * An open segment.
 *
 * Lines are streamed rather than buffered so a dense window does not hold
 * every transaction in memory a second time.
 */
export interface OpenSegment {
  write(record: ArchiveRecord): void;
  /** Renames the finished file into place. */
  commit(): Promise<void>;
  /** Discards the partial file. Safe to call after a failed write. */
  abort(): Promise<void>;
}

export async function openSegment(
  root: string,
  chainId: string,
  range: HeightRange,
): Promise<OpenSegment> {
  const partial = partialPath(root, chainId, range);
  const final = segmentPath(root, chainId, range);

  try {
    await mkdir(chainDir(root, chainId), { recursive: true });
  } catch (error) {
    throw new ArchiveWriteError(`cannot create archive directory for ${chainId}`, { cause: error });
  }

  const source = new PassThrough();
  const done = pipeline(source, createGzip(), createWriteStream(partial)).catch((error: unknown) => {
    throw new ArchiveWriteError(`archive write failed for ${chainId} ${range.minHeight}`, {
      cause: error,
    });
  });
  // Abort destroys the stream, which rejects the pipeline. Only commit awaits
  // `done`, so without a second handler that rejection is unhandled and takes
  // the process down on a path that is meant to be recoverable.
  done.catch(() => undefined);

  return {
    write(record) {
      source.write(`${JSON.stringify(record)}\n`);
    },
    async commit() {
      source.end();
      await done;
      // Atomic: a reader either sees the finished segment or nothing at all.
      // A crash mid-write leaves only the partial, which readers ignore.
      await rename(partial, final);
    },
    async abort() {
      source.destroy();
      await rm(partial, { force: true });
    },
  };
}

/**
 * Fails at startup rather than on the first committed window.
 *
 * A capture job that discovers an unwritable archive an hour into a backfill
 * has already advanced its cursor over blocks it did not archive.
 */
export async function ensureArchiveWritable(root: string): Promise<void> {
  const probe = join(root, '.write-probe');
  try {
    await mkdir(root, { recursive: true });
    await writeFile(probe, '');
    await unlink(probe);
  } catch (error) {
    throw new ArchiveWriteError(`archive directory ${root} is not writable`, { cause: error });
  }
}
