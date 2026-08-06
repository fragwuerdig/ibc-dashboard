/**
 * Denominations relayers pay fees in, mapped to their price-provider id.
 *
 * `uluna` is Luna Classic, whose CoinGecko id is `terra-luna`. The post-fork
 * chain is `terra-luna-2` and trades some four orders of magnitude higher --
 * using it here would silently inflate every Terra Classic total.
 *
 * A denomination absent from this map is still recorded and still displayed in
 * native units; only its USD equivalent is unavailable.
 */
export const DENOM_PRICE_IDS: Readonly<Record<string, string>> = {
  uluna: 'terra-luna',
  uusd: 'terrausd',
  uosmo: 'osmosis',
  uaxl: 'axelar',
  uusdc: 'usd-coin',
};

export function priceIdFor(denom: string): string | undefined {
  return DENOM_PRICE_IDS[denom];
}

/** Provider ids to request, deduplicated. */
export function pricedIds(): string[] {
  return [...new Set(Object.values(DENOM_PRICE_IDS))];
}
