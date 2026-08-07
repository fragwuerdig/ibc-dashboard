import { clsx, type ClassValue } from "clsx"
import { twMerge } from "tailwind-merge"
import { DENOMS, type CoinConfig } from "./config";

export function cn(...inputs: ClassValue[]) {
  return twMerge(clsx(inputs))
}

export function ellipsizeTxId(txId: string | null, startLength = 6, endLength = 6): string {
  if (!txId) return "-";
  if (txId.length <= startLength + endLength) return txId;
  return `${txId.slice(0, startLength)}...${txId.slice(-endLength)}`;
}

export function baseDenom(denom: string) {
    const parts = denom.split("/");
    return parts[parts.length - 1];
}

/**
 * Every suffix of a denomination path, longest first.
 *
 * A denomination arrives as the trace it travelled -- `transfer/channel-750/
 * uusdc`, or `transfer/channel-122/factory/inj1.../NBZ`. The registry knows it
 * by its origin name, which is the end of that path, but how much of the path
 * is trace depends on the route: one hop for the first, and a factory path that
 * itself contains slashes for the second. Trying successively shorter suffixes
 * finds the registry's name without having to parse the trace.
 */
function denomSuffixes(denom: string): string[] {
    const parts = denom.split("/");
    return parts.map((_, i) => parts.slice(i).join("/"));
}

/**
 * What a denomination is and how to scale it.
 *
 * Resolution order is deliberate. The curated list wins because it carries an
 * icon and a name worth showing. The registry answers for everything else,
 * which is most of what crosses these channels. Nothing guesses: a denomination
 * neither list knows gets `decimals: null`, and its amounts are shown in base
 * units rather than scaled by an assumption.
 *
 * Guessing used to happen here -- six decimals for anything unknown. It is
 * right for the `u` denominations that dominate and wrong by twelve orders of
 * magnitude for `inj`, by two for `basecro`, and by anything at all for a
 * factory token, all while looking exactly as confident as a correct figure.
 */
export function coinConfigForDenom(
    denom: string,
    registry?: ReadonlyMap<string, { symbol: string; decimals: number }>,
): CoinConfig {
    const base = baseDenom(denom);
    const curated = DENOMS[base];
    if (curated) {
        return curated;
    }

    if (registry) {
        for (const candidate of denomSuffixes(denom)) {
            // Lower-cased as a fallback because an Ethereum contract address is
            // case-insensitive: the same token arrives checksum-cased or not
            // depending on who wrote the packet.
            const known = registry.get(candidate) ?? registry.get(candidate.toLowerCase());
            if (known) {
                // No icon: the registry supplies logo URLs, but loading images
                // from a third-party host on every row is a different decision
                // than reading a number from it. DenomIcon shows a question
                // mark instead.
                return { symbol: known.symbol, decimals: known.decimals, name: known.symbol, icon: "" };
            }
        }
    }

    return {
        symbol: fallbackSymbol(base),
        decimals: null,
        name: base,
        icon: "",
    };
}

/**
 * A readable stand-in when nothing knows the denomination.
 *
 * Upper-casing is right for a ticker-shaped denom and wrong for everything
 * else: a token arriving over an Ethereum light client is named by its
 * contract address, which becomes `0X2260FAC5E5542A773AA44FBCFEDF7C193BC2C599`
 * -- forty-two characters of shouting in a table cell.
 */
function fallbackSymbol(base: string): string {
    if (/^0x[0-9a-f]+$/i.test(base) || base.length > 16) return ellipsizeTxId(base, 6, 4);
    return base.toUpperCase();
}

export function formatNumber(num: number, p: number, keepDecimals = 2): string {
  const scaled = num / Math.pow(10, p);
  let suffix = '';
  let value = scaled;

  if (Math.abs(scaled) >= 1e12) {
    value = scaled / 1e12;
    suffix = 'T';
  } else if (Math.abs(scaled) >= 1e9) {
    value = scaled / 1e9;
    suffix = 'B';
  } else if (Math.abs(scaled) >= 1e6) {
    value = scaled / 1e6;
    suffix = 'M';
  } else if (Math.abs(scaled) >= 1e3) {
    value = scaled / 1e3;
    suffix = 'k';
  }

  return `${parseFloat(value.toFixed(keepDecimals))}${suffix}`;
}

/**
 * One coin amount, at a precision that survives being small.
 *
 * `formatNumber` is built for aggregates and rounds to two decimals, which
 * turns a single relay fee of 2100uosmo into "0 OSMO" -- a claim that the
 * relayer paid nothing. Amounts below one unit keep three significant digits
 * instead, so the figure stays true at both ends of the range.
 */
export function formatCoinAmount(amount: number, decimals: number, minDecimals = 2): string {
  const scaled = amount / Math.pow(10, decimals);
  if (scaled === 0) return '0';
  if (Math.abs(scaled) < 1) return String(parseFloat(scaled.toPrecision(3)));
  return formatNumber(amount, decimals, minDecimals);
}

/** An amount rendered in base units, because how to scale it is unknown. */
export interface CoinValue {
  text: string;
  /** True when the figure is raw base units rather than whole tokens. */
  baseUnits: boolean;
}

/**
 * An amount, scaled when that is possible and honest when it is not.
 *
 * A denomination with unknown decimals cannot be scaled, and picking a number
 * anyway produces a figure that is wrong by orders of magnitude while looking
 * ordinary. Base units are unhelpful to read but they are the amount that is
 * actually recorded, so callers can label them rather than mislead.
 */
export function formatCoinValue(amount: number, coin: CoinConfig): CoinValue {
  if (coin.decimals === null) {
    return { text: amount.toLocaleString('en-US'), baseUnits: true };
  }
  return {
    text: formatCoinAmount(amount, coin.decimals, coin.minDecimals ?? 2),
    baseUnits: false,
  };
}

/** Why an amount is shown unscaled, for a tooltip or caption. */
export const BASE_UNITS_HINT =
  'Base units: this denomination is not in the registry, so how many decimals it has is unknown.';

/**
 * Sums the priced rows of a fee-totals response.
 *
 * Unpriced denominations are counted separately rather than added as zero:
 * treating an unknown price as no value would quietly understate spend.
 */
export function usdTotal(
  totals: readonly { usd: string | null }[],
): { usd: number; unpriced: number } {
  let usd = 0;
  let unpriced = 0;
  for (const row of totals) {
    if (row.usd === null) unpriced += 1;
    else usd += Number(row.usd);
  }
  return { usd, unpriced };
}

/** Relaying a packet costs well under a cent, so a plain currency format would
 *  render most real figures as $0.00. */
export function formatUsd(value: number): string {
  if (value === 0) return "$0.00";
  if (value > 0 && value < 0.01) return "<$0.01";
  return value.toLocaleString("en-US", { style: "currency", currency: "USD" });
}

export function dateRangeToTimestamps(range: { from: Date; to: Date }): { from?: number; to?: number } {

  const fromMidnight = new Date(range.from);
  fromMidnight.setHours(0, 0, 0, 0);
  const fromTimestamp = fromMidnight.getTime();

  const toMidnight = new Date(range.to);
  toMidnight.setHours(23, 59, 59, 999);
  const toTimestamp = toMidnight.getTime();

  return { from: fromTimestamp / 1000, to: toTimestamp / 1000 };
}
/**
 * Appends a page, skipping rows already held.
 *
 * Both grids accumulate pages client-side against an OFFSET-paged API, so a
 * row that arrives while someone is reading shifts the window and pushes rows
 * from page N onto page N+1. Appending blindly shows those twice. Keying on
 * each row's identity makes the merge idempotent, which also covers a page
 * fetched twice for any other reason.
 */
export function appendUnique<T>(
  prev: readonly T[],
  next: readonly T[],
  keyOf: (row: T) => string,
): T[] {
  const seen = new Set(prev.map(keyOf));
  const merged = [...prev];
  for (const row of next) {
    const key = keyOf(row);
    if (seen.has(key)) continue;
    seen.add(key);
    merged.push(row);
  }
  return merged;
}
