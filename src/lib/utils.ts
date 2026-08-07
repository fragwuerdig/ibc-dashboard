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

export function coinConfigForDenom(denom: string): CoinConfig{
    const base = baseDenom(denom);
    const lookup = DENOMS[base];
    if (lookup) {
        return lookup;
    }
    // An uncurated denomination has no icon, and says so. It used to name a
    // file that has never existed, so every unknown token rendered as a broken
    // image -- see DenomIcon, which turns an empty icon into a question mark.
    return {
        symbol: base.toUpperCase(),
        decimals: 6,
        name: base,
        icon: "",
    };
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