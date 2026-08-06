import { createReadStream } from 'node:fs';
import { readdir } from 'node:fs/promises';
import { createInterface } from 'node:readline';
import { createGunzip } from 'node:zlib';
import { z } from 'zod';
import { txSchema } from '../rpc/schemas.js';
import { chainDir, parseSegmentName, segmentPath, type HeightRange } from './paths.js';
import type { ArchiveRecord } from './writer.js';

/**
 * Reads the archive back.
 *
 * Validation is not ceremony here. The archive is the source of truth for
 * every derived table, so a line that has been truncated or corrupted must
 * fail visibly rather than decode into a row full of nulls that silently
 * replaces good data.
 */

const archiveRecordSchema = z.object({
  chainId: z.string(),
  tx: txSchema,
  time: z.string(),
});

export class ArchiveReadError extends Error {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = 'ArchiveReadError';
  }
}

/**
 * Every committed segment for a chain, in height order.
 *
 * Partials and anything else in the directory are ignored -- a segment is
 * only a segment once it has been renamed into place.
 */
export async function listSegments(root: string, chainId: string): Promise<HeightRange[]> {
  let names: string[];
  try {
    names = await readdir(chainDir(root, chainId));
  } catch (error) {
    // A chain with nothing captured yet has no directory. That is "no
    // segments", not a failure.
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw new ArchiveReadError(`cannot list archive for ${chainId}`, { cause: error });
  }

  return names
    .map(parseSegmentName)
    .filter((range): range is HeightRange => range !== null)
    .sort((a, b) => a.minHeight - b.minHeight);
}

/** Streams one segment's records in the order they were written. */
export async function* readSegment(
  root: string,
  chainId: string,
  range: HeightRange,
): AsyncGenerator<ArchiveRecord> {
  const path = segmentPath(root, chainId, range);

  let lines: AsyncIterable<string>;
  try {
    lines = createInterface({
      input: createReadStream(path).pipe(createGunzip()),
      crlfDelay: Infinity,
    });
  } catch (error) {
    throw new ArchiveReadError(`cannot open segment ${path}`, { cause: error });
  }

  let lineNumber = 0;
  for await (const line of lines) {
    lineNumber += 1;
    if (line.length === 0) continue;

    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch (error) {
      throw new ArchiveReadError(`segment ${path} line ${lineNumber} is not JSON`, { cause: error });
    }

    const record = archiveRecordSchema.safeParse(parsed);
    if (!record.success) {
      throw new ArchiveReadError(`segment ${path} line ${lineNumber} is not an archive record`);
    }
    yield record.data;
  }
}
