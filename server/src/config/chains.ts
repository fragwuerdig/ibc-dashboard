/**
 * Chain identity, ingestion source, and backfill floor for every indexed chain.
 *
 * `id` values must match the keys of CHAINS in src/lib/config.ts exactly -- the
 * frontend renders them into table cells and uses them as explorer lookup keys.
 *
 * `floorHeight` is the earliest block each node still retains, measured
 * 2026-08-05. These floors rise as the nodes prune, so a backfill that starts
 * later reaches less far back. They are a starting point, not a guarantee: the
 * orchestrator clamps to whatever the node reports at run time.
 */

export type ChainId = 'columbus-5' | 'osmosis-1' | 'axelar-dojo-1' | 'noble-1';

export interface ChainConfig {
  readonly id: ChainId;
  readonly rpcUrl: string;
  readonly floorHeight: number;
  /** Lower runs first. Terra Classic leads: its reachable window is the deepest
   *  and the only one whose loss is not recoverable from a shallower source. */
  readonly backfillPriority: number;
  /** Approximate seconds per block, used to size live-tail polling. */
  readonly blockTimeSeconds: number;
}

const DEFAULT_RPC: Record<ChainId, string> = {
  'columbus-5': 'https://tc-rpc.luncgoblins.com',
  'osmosis-1': 'https://osmo-rpc.luncgoblins.com',
  'axelar-dojo-1': 'https://axelar-rpc.luncgoblins.com',
  'noble-1': 'https://noble-rpc.luncgoblins.com',
};

const ENV_KEY: Record<ChainId, string> = {
  'columbus-5': 'RPC_COLUMBUS_5',
  'osmosis-1': 'RPC_OSMOSIS_1',
  'axelar-dojo-1': 'RPC_AXELAR_DOJO_1',
  'noble-1': 'RPC_NOBLE_1',
};

const FLOOR_HEIGHT: Record<ChainId, number> = {
  'columbus-5': 22_883_439,
  'osmosis-1': 50_875_141,
  'axelar-dojo-1': 26_141_942,
  'noble-1': 50_609_080,
};

const BACKFILL_PRIORITY: Record<ChainId, number> = {
  'columbus-5': 0,
  'osmosis-1': 1,
  'axelar-dojo-1': 2,
  'noble-1': 3,
};

const BLOCK_TIME_SECONDS: Record<ChainId, number> = {
  'columbus-5': 6,
  'osmosis-1': 1,
  'axelar-dojo-1': 5,
  'noble-1': 1,
};

export const CHAIN_IDS: readonly ChainId[] = [
  'columbus-5',
  'osmosis-1',
  'axelar-dojo-1',
  'noble-1',
];

export function loadChains(env: NodeJS.ProcessEnv = process.env): ChainConfig[] {
  return CHAIN_IDS.map((id) => ({
    id,
    rpcUrl: stripTrailingSlash(env[ENV_KEY[id]] ?? DEFAULT_RPC[id]),
    floorHeight: FLOOR_HEIGHT[id],
    backfillPriority: BACKFILL_PRIORITY[id],
    blockTimeSeconds: BLOCK_TIME_SECONDS[id],
  })).sort((a, b) => a.backfillPriority - b.backfillPriority);
}

export function isChainId(value: string): value is ChainId {
  return (CHAIN_IDS as readonly string[]).includes(value);
}

function stripTrailingSlash(url: string): string {
  return url.endsWith('/') ? url.slice(0, -1) : url;
}
