/**
 * Query parameter parsing for the dashboard contract.
 *
 * The shapes here are dictated by the existing frontend (src/lib/queries.ts
 * and its consumers), not chosen. The subtleties are load-bearing:
 * timestamps are seconds, and `relayers` present-but-empty means "no filter".
 */

export const DEFAULT_LIMIT = 100;
export const MAX_LIMIT = 1000;

export function parseLimit(value: string | null): number {
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed <= 0) return DEFAULT_LIMIT;
  return Math.min(parsed, MAX_LIMIT);
}

export function parsePage(value: string | null): number {
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed < 0) return 0;
  return parsed;
}

/**
 * Unix seconds, as produced by dateRangeToTimestamps in src/lib/utils.ts.
 * Both bounds are inclusive.
 */
export function parseTimestamp(value: string | null): Date | null {
  if (value === null || value === '') return null;
  const seconds = Number(value);
  if (!Number.isFinite(seconds)) return null;
  return new Date(seconds * 1000);
}

/**
 * Comma-joined relayer addresses.
 *
 * `RELAYERS.all.addresses` is `[]` and `[]` is truthy in JavaScript, so the
 * frontend sends the literal `relayers=` when "All Relayers" is selected.
 * Treating that as "match nothing" empties three of the four endpoints, so
 * present-but-empty must mean no filter -- exactly like the parameter being
 * absent.
 */
export function parseRelayers(value: string | null): string[] | null {
  if (value === null) return null;
  const addresses = value.split(',').map((a) => a.trim()).filter((a) => a.length > 0);
  return addresses.length > 0 ? addresses : null;
}

export function parseChain(value: string | null): string | null {
  return value === null || value === '' ? null : value;
}
