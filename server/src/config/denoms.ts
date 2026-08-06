/**
 * Denominations relayers pay fees in.
 *
 * `decimals` is load-bearing, not decoration: fees are stored in base units,
 * and a price is quoted per whole token. Converting without it inflates every
 * total by a factor of 10^decimals -- a million times over for these chains.
 *
 * `uluna` is Luna Classic, whose price id is `terra-luna`. The post-fork chain
 * is `terra-luna-2` and trades some four orders of magnitude higher; using it
 * here would silently inflate every Terra Classic total.
 *
 * A denomination absent from this map is still recorded and still displayed in
 * native units; only its USD equivalent is unavailable.
 */
export interface DenomMeta {
  priceId: string;
  decimals: number;
}

export const DENOM_META: Readonly<Record<string, DenomMeta>> = {
  uluna: { priceId: 'terra-luna', decimals: 6 },
  uusd: { priceId: 'terrausd', decimals: 6 },
  uosmo: { priceId: 'osmosis', decimals: 6 },
  uaxl: { priceId: 'axelar', decimals: 6 },
  uusdc: { priceId: 'usd-coin', decimals: 6 },
  uatom: { priceId: 'cosmos', decimals: 6 },
  // Noble relaying fees are paid in ATOM that arrived over transfer/channel-4,
  // and fees are stored under the denom exactly as the chain reports it. The
  // price join matches that string, so the trace -- not the base denom -- is
  // the key here. A different channel hashes differently and would need its own
  // entry; resolving traces at ingest would make one uatom entry cover them all.
  'ibc/EF48E6B1A1A19F47ECAEA62F5670C37C0580E86A9E88498B7E393EB6F49F33C0': {
    priceId: 'cosmos',
    decimals: 6,
  },
};

export function metaFor(denom: string): DenomMeta | undefined {
  return DENOM_META[denom];
}

/** Provider ids to request, deduplicated. */
export function pricedIds(): string[] {
  return [...new Set(Object.values(DENOM_META).map((meta) => meta.priceId))];
}
