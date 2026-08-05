import { describe, expect, it } from 'vitest';
import { CHAIN_IDS, isChainId, loadChains } from '../../src/config/chains.js';

describe('chain config', () => {
  it('exposes exactly the four indexed chains', () => {
    expect([...CHAIN_IDS].sort()).toEqual(
      ['axelar-dojo-1', 'columbus-5', 'noble-1', 'osmosis-1'].sort(),
    );
  });

  it('carries the retention floor measured for each node', () => {
    const floors = Object.fromEntries(loadChains({}).map((c) => [c.id, c.floorHeight]));
    expect(floors).toEqual({
      'columbus-5': 22_883_439,
      'osmosis-1': 50_875_141,
      'axelar-dojo-1': 26_141_942,
      'noble-1': 50_609_080,
    });
  });

  it('orders Terra Classic first for backfill', () => {
    expect(loadChains({}).map((c) => c.id)[0]).toBe('columbus-5');
  });

  it('defaults each chain to its public RPC endpoint', () => {
    const urls = Object.fromEntries(loadChains({}).map((c) => [c.id, c.rpcUrl]));
    expect(urls['columbus-5']).toBe('https://tc-rpc.luncgoblins.com');
    expect(urls['osmosis-1']).toBe('https://osmo-rpc.luncgoblins.com');
  });

  it('lets a chain be repointed at a local node', () => {
    const chains = loadChains({ RPC_COLUMBUS_5: 'http://localhost:26657' });
    expect(chains.find((c) => c.id === 'columbus-5')?.rpcUrl).toBe('http://localhost:26657');
  });

  it('strips a trailing slash so URL joining stays predictable', () => {
    const chains = loadChains({ RPC_NOBLE_1: 'http://localhost:26657/' });
    expect(chains.find((c) => c.id === 'noble-1')?.rpcUrl).toBe('http://localhost:26657');
  });

  it('recognises only the indexed chain ids', () => {
    expect(isChainId('columbus-5')).toBe(true);
    expect(isChainId('cosmoshub-4')).toBe(false);
  });
});
