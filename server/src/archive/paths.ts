import { join } from 'node:path';

/**
 * Segment naming.
 *
 * A segment covers one height range of one chain, and its name says so. That
 * is what lets the derive job pick work from a directory listing without
 * opening a single file, and what makes the archive inspectable with `ls`.
 *
 * Heights are zero-padded so lexical order matches numeric order. Without the
 * padding a listing sorts 10000 before 9000, and the reader would hand
 * derivation its ranges out of order.
 */

const HEIGHT_DIGITS = 13;
const SEGMENT_SUFFIX = '.ndjson.gz';
/** Written while a segment is still being filled; never selected by a reader. */
const PARTIAL_SUFFIX = '.partial';

export interface HeightRange {
  /** Inclusive. */
  minHeight: number;
  /** Exclusive, matching the ingester's window bounds. */
  maxHeight: number;
}

export function chainDir(root: string, chainId: string): string {
  return join(root, chainId);
}

export function segmentName(range: HeightRange): string {
  return `${pad(range.minHeight)}-${pad(range.maxHeight)}${SEGMENT_SUFFIX}`;
}

export function segmentPath(root: string, chainId: string, range: HeightRange): string {
  return join(chainDir(root, chainId), segmentName(range));
}

export function partialPath(root: string, chainId: string, range: HeightRange): string {
  return `${segmentPath(root, chainId, range)}${PARTIAL_SUFFIX}`;
}

/** Null for anything that is not a committed segment, including partials. */
export function parseSegmentName(name: string): HeightRange | null {
  if (!name.endsWith(SEGMENT_SUFFIX)) return null;
  const stem = name.slice(0, -SEGMENT_SUFFIX.length);
  const match = /^(\d+)-(\d+)$/.exec(stem);
  if (!match) return null;

  const minHeight = Number(match[1]);
  const maxHeight = Number(match[2]);
  if (!Number.isSafeInteger(minHeight) || !Number.isSafeInteger(maxHeight)) return null;
  if (maxHeight < minHeight) return null;
  return { minHeight, maxHeight };
}

function pad(height: number): string {
  return String(height).padStart(HEIGHT_DIGITS, '0');
}
