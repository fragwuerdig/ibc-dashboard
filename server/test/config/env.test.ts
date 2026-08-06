import { describe, expect, it } from 'vitest';
import { InvalidEnvError, MissingEnvError, loadConfig } from '../../src/config/env.js';

const base = { DATABASE_URL: 'postgres://u:p@localhost:5432/db' };

describe('env config', () => {
  it('fails with a named error when DATABASE_URL is absent', () => {
    expect(() => loadConfig({})).toThrow(MissingEnvError);
    expect(() => loadConfig({})).toThrow(/DATABASE_URL/);
  });

  it('treats an empty DATABASE_URL as missing rather than valid', () => {
    expect(() => loadConfig({ DATABASE_URL: '' })).toThrow(MissingEnvError);
  });

  it('accepts each supported role', () => {
    for (const role of ['api', 'ingest', 'both'] as const) {
      expect(loadConfig({ ...base, ROLE: role }).role).toBe(role);
    }
  });

  it('rejects an unknown role instead of silently defaulting', () => {
    expect(() => loadConfig({ ...base, ROLE: 'worker' })).toThrow(InvalidEnvError);
  });

  it('defaults role to both when unset', () => {
    expect(loadConfig(base).role).toBe('both');
  });

  it('applies tuning defaults when unset', () => {
    const config = loadConfig(base);
    expect(config.rpcConcurrency).toBe(4);
    expect(config.rpcMaxRetries).toBe(5);
    expect(config.backfillWindow).toBe(10_000);
    expect(config.backfillStopHeight).toBeNull();
  });

  it('rejects a non-positive or non-integer tuning value', () => {
    expect(() => loadConfig({ ...base, RPC_CONCURRENCY: '0' })).toThrow(InvalidEnvError);
    expect(() => loadConfig({ ...base, RPC_CONCURRENCY: '-1' })).toThrow(InvalidEnvError);
    expect(() => loadConfig({ ...base, BACKFILL_WINDOW: '1.5' })).toThrow(InvalidEnvError);
    expect(() => loadConfig({ ...base, BACKFILL_WINDOW: 'lots' })).toThrow(InvalidEnvError);
  });

  it('reads an optional stop height when provided', () => {
    expect(loadConfig({ ...base, BACKFILL_STOP_HEIGHT: '12345' }).backfillStopHeight).toBe(12_345);
  });

  it('binds every interface unless HOST narrows it', () => {
    expect(loadConfig(base).host).toBe('0.0.0.0');
    expect(loadConfig({ ...base, HOST: '127.0.0.1' }).host).toBe('127.0.0.1');
    expect(loadConfig({ ...base, HOST: '10.18.24.5' }).host).toBe('10.18.24.5');
    expect(loadConfig({ ...base, HOST: '::1' }).host).toBe('::1');
  });

  it('points a host:port HOST at PORT rather than binding to nothing', () => {
    expect(() => loadConfig({ ...base, HOST: '10.18.24.5:8080' })).toThrow(/set the port in PORT/);
    expect(() => loadConfig({ ...base, HOST: '' })).toThrow(InvalidEnvError);
  });
});
