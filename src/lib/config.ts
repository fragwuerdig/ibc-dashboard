
export const API_URL = "https://ibc-api.luncgoblins.com"

export interface CoinConfig {
  symbol: string;
  decimals: number;
  name: string;
  icon: string;
}

export interface ChainConfig {
  name: string;
  icon: string;
  explorerUrlTxLookup: string;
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
  },
  "uusd": {
    symbol: "USTC",
    decimals: 6,
    name: "TerraUSD Classic",
    icon: "/denoms/uusd.png",
  },
  "uusdc": {
    symbol: "USDC",
    decimals: 6,
    name: "USD Coin",
    icon: "/denoms/uusdc.png",
  },
  "ukrw": {
    symbol: "KRW",
    decimals: 6,
    name: "TerraKRW",
    icon: "/denoms/ukrw.png",
  },
  "uosmo": {
    symbol: "OSMO",
    decimals: 6,
    name: "Osmosis",
    icon: "/denoms/uosmo.webp",
  },
  "cw20:terra1vhgq25vwuhdhn9xjll0rhl2s67jzw78a4g2t78y5kz89q9lsdskq2pxcj2": {
    symbol: "JURIS",
    decimals: 6,
    name: "Juris Protocol",
    icon: "/denoms/ujuris.jpg",
  },
}

export const CHAINS: Record<string, ChainConfig> = {
  "columbus-5": {
    name: "Terra Classic",
    icon: "/chains/columbus-5.png",
    explorerUrlTxLookup: "https://finder.terraclassic.community/mainnet/tx/",
  },
  "osmosis-1": {
    name: "Osmosis",
    icon: "/chains/osmosis.png",
    explorerUrlTxLookup: "https://www.mintscan.io/osmosis/txs/",
  },
}

export const RELAYERS: Record<string, RelayerConfig> = {
  "luncgoblins": {
    name: "LuncGoblins",
    icon: "/relayers/luncgoblins.jpg",
    description: "a.k.a. Frag - is a a Developer, Community member and infrastructure provider on Terra Classic. Relaying and validating with the power of the Teddy. #blamefrag for IBC disconnectivity. Or anything else, really.",
    addresses: [
      "terra1hfhr4uup3n8wca6ksl2fs07w4hmx3qytaqyvj4",
      "osmo1k5pp46xyhu4w9sa6dlzjs5yaw9py078dem9xks"
    ],
  },
  "all": {
    name: "All Relayers",
    icon: "/relayers/all.png",
    description: "Let's have a look at the aggregated data from all relayers that serve on the chains indexed by this very dashboard.",
    addresses: [],
  },
}