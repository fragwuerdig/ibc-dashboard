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

/**
 * A parameter the request cannot be answered without.
 *
 * The paged endpoints treat everything as optional -- an absent filter means
 * "no filter" -- but a packet lookup has no meaningful default, so an absent
 * value is a bad request rather than a broader query.
 */
export function requireParam(value: string | null, name: string): string {
  if (value === null || value === '') throw new HttpError(400, `${name} is required`);
  return value;
}

/**
 * A packet sequence. Kept as a string all the way to Postgres: sequences on
 * busy channels exceed the safe integer range, and a round trip through a
 * JavaScript number would silently round one.
 */
export function parseSequence(value: string | null): string {
  const sequence = requireParam(value, 'sequence');
  if (!/^\d+$/.test(sequence)) throw new HttpError(400, 'sequence must be a positive integer');
  return sequence;
}

/**
 * A response status a handler chooses deliberately.
 *
 * The five paged endpoints always answer 200, so the server turned every
 * rejected promise into a 500. A packet lookup has two legitimate non-200
 * answers -- an unusable key and a packet nobody has -- and neither is an
 * internal error.
 */
export class HttpError extends Error {
  constructor(
    readonly status: number,
    message: string,
    /**
     * A stable identifier for callers that must act on *which* failure this is.
     * The server answers 404 for an unknown route too, so a client cannot tell
     * "this packet is not indexed" from "this deployment has no packet
     * endpoint" by status alone -- and guessing wrong makes the page claim a
     * packet does not exist when the API simply predates the feature.
     */
    readonly code?: string,
  ) {
    super(message);
    this.name = 'HttpError';
  }
}
