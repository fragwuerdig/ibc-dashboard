import { join } from 'node:path';
import type { DecodedLeg, DecodedSend, LegType } from '../../src/decode/events.js';
import { migrate } from '../../src/db/migrate.js';
import { createPool, type DbPool } from '../../src/db/pool.js';
import type { PersistedLeg, PersistedSend } from '../../src/db/legs.js';
import type { PersistedFee } from '../../src/db/fees.js';

export const TEST_DATABASE_URL =
  process.env.TEST_DATABASE_URL ?? 'postgres://test:test@localhost:55432/ibctest';

const MIGRATIONS = join(import.meta.dirname, '..', '..', 'src', 'db', 'migrations');

export async function setupDb(): Promise<DbPool> {
  const pool = createPool(TEST_DATABASE_URL);
  await migrate(pool, MIGRATIONS);
  return pool;
}

export async function truncateAll(pool: DbPool): Promise<void> {
  await pool.query(
    'TRUNCATE relay_legs, packet_sends, transfers, daily_leg_counts, chain_cursors, channel_peers, ingest_gaps, relay_txs, daily_relay_fees, denom_prices, transfer_txs, progress_samples',
  );
}

export function makeFee(
  chainId: string,
  options: {
    time?: Date;
    payer?: string;
    coins?: Array<{ denom: string; amount: string }>;
    txHash?: string;
    gasWanted?: number | null;
    gasUsed?: number | null;
  } = {},
): PersistedFee {
  return {
    chainId,
    txHash: options.txHash ?? `FEE${(counter += 1)}`,
    height: 3000 + counter,
    time: options.time ?? new Date('2026-07-01T02:00:00Z'),
    payer: options.payer ?? 'terra1relayer',
    coins: options.coins ?? [{ denom: 'uluna', amount: '18452874' }],
    // `in` rather than `??` so an explicit null survives -- nodes do omit gas.
    gasWanted: 'gasWanted' in options ? options.gasWanted! : 200000,
    gasUsed: 'gasUsed' in options ? options.gasUsed! : 150000,
  };
}

let counter = 0;

interface PacketOptions {
  srcPort?: string;
  srcChannel?: string;
  dstPort?: string;
  dstChannel?: string;
  sequence?: string;
}

export function makeSend(
  chainId: string,
  options: PacketOptions & { time?: Date; denom?: string; amount?: string } = {},
): PersistedSend {
  const send: DecodedSend & { time: Date } = {
    chainId,
    txHash: `SEND${(counter += 1)}`,
    msgIndex: 0,
    height: 1000 + counter,
    time: options.time ?? new Date('2026-07-01T00:00:00Z'),
    srcPort: options.srcPort ?? 'transfer',
    srcChannel: options.srcChannel ?? 'channel-1',
    dstPort: options.dstPort ?? 'transfer',
    dstChannel: options.dstChannel ?? 'channel-72',
    sequence: options.sequence ?? '1',
    denom: options.denom ?? 'uluna',
    amount: options.amount ?? '1000000',
    sender: 'terra1sender',
    receiver: 'osmo1receiver',
    raw: { type: 'send_packet' },
  };
  return send;
}

export function makeLeg(
  chainId: string,
  legType: LegType,
  options: PacketOptions & { time?: Date; relayer?: string } = {},
): PersistedLeg {
  const leg: DecodedLeg & { time: Date } = {
    chainId,
    txHash: `LEG${(counter += 1)}`,
    msgIndex: 1,
    height: 2000 + counter,
    time: options.time ?? new Date('2026-07-01T01:00:00Z'),
    legType,
    relayer: options.relayer ?? 'terra1relayer',
    srcPort: options.srcPort ?? 'transfer',
    srcChannel: options.srcChannel ?? 'channel-1',
    dstPort: options.dstPort ?? 'transfer',
    dstChannel: options.dstChannel ?? 'channel-72',
    sequence: options.sequence ?? '1',
    raw: { type: `${legType}_packet` },
  };
  return leg;
}
