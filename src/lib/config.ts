
const PUBLIC_API = "https://ibc-api.luncgoblins.com"

// Set VITE_API_URL at build time to point the dashboard elsewhere. An empty
// value makes requests same-origin, which is how the Docker stack serves the
// site and the API together behind one nginx. Unset keeps the public host, so
// an external build is unaffected.
//
// Same-origin has no meaning under `vite dev` -- nothing serves the API next to
// the dev server, so the requests come back as index.html and every view fails
// to parse. The .env that Compose reads carries the empty production value and
// vite loads it in dev too, so dev falls back to the public host rather than to
// itself. Point VITE_API_URL at a local API to override this.
const configured = import.meta.env.VITE_API_URL

export const API_URL =
  configured === undefined || (configured === "" && import.meta.env.DEV)
    ? PUBLIC_API
    : configured

export interface CoinConfig {
  symbol: string;
  /** Null when nothing knows how to scale this denomination. Amounts are then
   *  shown in base units rather than scaled by an assumption. */
  decimals: number | null;
  name: string;
  icon: string;
  minDecimals?: number;
}

export interface ChainConfig {
  name: string;
  icon: string;
  explorerUrlTxLookup: string;
  /** Rough seconds per block. Only used to express a backlog in chain time,
   *  which is far more readable than a raw block count. */
  avgBlockSeconds: number;
}

export interface RelayerConfig {
  name: string;
  icon: string;
  description: string;
  addresses: string[];
}

export const DENOMS: Record<string, CoinConfig> = {
  "uluna": {
    symbol: "LUNC",
    decimals: 6,
    name: "Luna Classic",
    icon: "/denoms/uluna.png",
    minDecimals: 2,
  },
  "uusd": {
    symbol: "USTC",
    decimals: 6,
    name: "TerraUSD Classic",
    icon: "/denoms/uusd.png",
    minDecimals: 2,
  },
  "uusdc": {
    symbol: "USDC",
    decimals: 6,
    name: "USD Coin",
    icon: "/denoms/uusdc.png",
    minDecimals: 2,
  },
  "uatom": {
    symbol: "ATOM",
    decimals: 6,
    name: "Cosmos Hub",
    icon: "/denoms/uatom.png",
    minDecimals: 2,
  },
  // Relaying fees are paid on Noble in ATOM that arrived over transfer/channel-4,
  // and the API passes the trace through unresolved. coinConfigForDenom keys on
  // the last "/" segment, so the hash is the lookup key -- without this the fee
  // table renders the bare hash. Tied to that one channel: a different route
  // hashes differently and falls through again. Resolving traces server-side is
  // the fix that generalises, and would also let the denom be priced.
  "EF48E6B1A1A19F47ECAEA62F5670C37C0580E86A9E88498B7E393EB6F49F33C0": {
    symbol: "ATOM",
    decimals: 6,
    name: "Cosmos Hub",
    icon: "/denoms/uatom.png",
    minDecimals: 2,
  },
  "ukrw": {
    symbol: "KRW",
    decimals: 6,
    name: "TerraKRW",
    icon: "/denoms/ukrw.png",
    minDecimals: 2,
  },
  "uosmo": {
    symbol: "OSMO",
    decimals: 6,
    name: "Osmosis",
    icon: "/denoms/uosmo.webp",
    minDecimals: 2,
  },
  "cw20:terra1vhgq25vwuhdhn9xjll0rhl2s67jzw78a4g2t78y5kz89q9lsdskq2pxcj2": {
    symbol: "JURIS",
    decimals: 6,
    name: "Juris Protocol",
    icon: "/denoms/ujuris.jpg",
    minDecimals: 2,
  },
  "weth-wei": {
    symbol: "WETH",
    decimals: 18,
    name: "Wrapped Ether",
    icon: "/denoms/weth.png",
    minDecimals: 4,
  },
  "wbnb-wei": {
    symbol: "WBNB",
    decimals: 18,
    name: "Wrapped BNB",
    icon: "/denoms/wbnb.svg",
    minDecimals: 4,
  },
  "uaxl": {
    symbol: "AXL",
    decimals: 6,
    name: "Axelar",
    icon: "/denoms/uaxl.png",
    minDecimals: 2,
  },
  "wbtc-satoshi": {
    symbol: "WBTC",
    decimals: 8,
    name: "Wrapped Bitcoin",
    icon: "/denoms/wbtc.png",
    minDecimals: 6,
  },
}

export const CHAINS: Record<string, ChainConfig> = {
  "columbus-5": {
    name: "Terra Classic",
    // Chains are shown with their native token's logo, which the repo already
    // carries for the denominations. The placeholders these replaced were
    // lettered badges -- LUNC, OSMO, AXL, NBL -- which read as missing artwork
    // rather than as a chain. Noble is the exception: it has a logo of its own
    // that looks nothing like the USDC it issues, taken from the cosmos
    // chain-registry.
    icon: "/denoms/uluna.png",
    // The path segment selects the chain by ID, not by network: the finder is
    // multi-chain now and resolves it against hexxagon's chain registry. A
    // literal "mainnet" matches nothing there and falls back to the first
    // mainnet entry in the registry -- Allora -- so the tx is looked up on the
    // wrong chain and comes back missing.
    explorerUrlTxLookup: "https://finder.terraclassic.community/columbus-5/tx/",
    avgBlockSeconds: 6,
  },
  "osmosis-1": {
    name: "Osmosis",
    icon: "/denoms/uosmo.webp",
    explorerUrlTxLookup: "https://www.mintscan.io/osmosis/txs/",
    avgBlockSeconds: 1,
  },
  "axelar-dojo-1": {
    name: "Axelar",
    icon: "/denoms/uaxl.png",
    explorerUrlTxLookup: "https://axelarscan.io/tx/",
    avgBlockSeconds: 5,
  },
  "noble-1": {
    name: "Noble",
    icon: "/chains/noble.png",
    explorerUrlTxLookup: "https://www.mintscan.io/noble/txs/",
    avgBlockSeconds: 1,
  },
}

/**
 * Address to curated relayer, built from the same list the selector uses.
 *
 * An address absent from it renders as an address rather than as "unknown" --
 * the dashboard has no basis for claiming a relayer is unidentified when it
 * only means nobody has curated them.
 */
export function relayerForAddress(address: string | null): RelayerConfig | null {
  if (!address) return null;
  for (const relayer of Object.values(RELAYERS)) {
    if (relayer.addresses.includes(address)) return relayer;
  }
  return null;
}

export const RELAYERS: Record<string, RelayerConfig> = {
  "luncgoblins": {
    name: "LuncGoblins",
    icon: "/relayers/luncgoblins.jpg",
    description: "a.k.a. Frag - is a developer, community member and infrastructure provider on Terra Classic. Relaying and validating with the power of the Teddy. #blamefrag for IBC disconnectivity. Or anything else, actually.",
    addresses: [
      "terra1hfhr4uup3n8wca6ksl2fs07w4hmx3qytaqyvj4",
      "osmo1k5pp46xyhu4w9sa6dlzjs5yaw9py078dem9xks",
      "axelar1k5pp46xyhu4w9sa6dlzjs5yaw9py078d4wq7tr",
      "noble1k5pp46xyhu4w9sa6dlzjs5yaw9py078derr7cv"
    ],
  },
  "all": {
    name: "All Relayers",
    icon: "/relayers/all.png",
    description: "Let's have a look at the aggregated data from all relayers that serve on the chains indexed by this very dashboard.",
    addresses: [],
  },
}