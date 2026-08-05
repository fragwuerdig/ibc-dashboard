import { describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { CircuitOpenError, RpcClient, RpcError, backoffMs } from '../../src/rpc/client.js';

const schema = z.object({ ok: z.boolean() });

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

function makeClient(fetchImpl: typeof fetch, overrides: Partial<{ maxRetries: number; concurrency: number; circuitThreshold: number }> = {}) {
  return new RpcClient({
    chainId: 'columbus-5',
    baseUrl: 'https://example.test',
    concurrency: overrides.concurrency ?? 4,
    maxRetries: overrides.maxRetries ?? 3,
    circuitThreshold: overrides.circuitThreshold ?? 12,
    fetchImpl,
    sleepImpl: async () => undefined,
  });
}

describe('RpcClient', () => {
  it('returns the validated result on success', async () => {
    const fetchImpl = vi.fn(async () => jsonResponse({ result: { ok: true } }));
    const client = makeClient(fetchImpl as unknown as typeof fetch);
    await expect(client.call('/status', {}, schema)).resolves.toEqual({ ok: true });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it('retries a 502 and returns the eventual success', async () => {
    const fetchImpl = vi
      .fn()
      .mockResolvedValueOnce(new Response('bad gateway', { status: 502 }))
      .mockResolvedValueOnce(new Response('bad gateway', { status: 502 }))
      .mockResolvedValueOnce(jsonResponse({ result: { ok: true } }));
    const client = makeClient(fetchImpl as unknown as typeof fetch);

    await expect(client.call('/status', {}, schema)).resolves.toEqual({ ok: true });
    expect(fetchImpl).toHaveBeenCalledTimes(3);
  });

  it('bounds the retry budget rather than retrying forever', async () => {
    const fetchImpl = vi.fn(async () => new Response('bad gateway', { status: 502 }));
    const client = makeClient(fetchImpl as unknown as typeof fetch, { maxRetries: 2 });

    await expect(client.call('/status', {}, schema)).rejects.toThrow(RpcError);
    expect(fetchImpl).toHaveBeenCalledTimes(3); // initial + 2 retries
  });

  it('does not retry a malformed query, which no retry can fix', async () => {
    const fetchImpl = vi.fn(async () => jsonResponse({ error: { code: -32602, message: 'Invalid params' } }));
    const client = makeClient(fetchImpl as unknown as typeof fetch);

    await expect(client.call('/tx_search', {}, schema)).rejects.toThrow(/rpc error/);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it('treats a truncated non-JSON body as retryable', async () => {
    const fetchImpl = vi
      .fn()
      .mockResolvedValueOnce(new Response('<html>502 Bad Gateway</html>', { status: 200 }))
      .mockResolvedValueOnce(jsonResponse({ result: { ok: true } }));
    const client = makeClient(fetchImpl as unknown as typeof fetch);

    await expect(client.call('/status', {}, schema)).resolves.toEqual({ ok: true });
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });

  it('fails a response missing result rather than returning undefined', async () => {
    const fetchImpl = vi.fn(async () => jsonResponse({ jsonrpc: '2.0' }));
    const client = makeClient(fetchImpl as unknown as typeof fetch, { maxRetries: 0 });

    await expect(client.call('/status', {}, schema)).rejects.toThrow(/failed validation/);
  });

  it('opens the circuit after sustained failures and rejects fast', async () => {
    const fetchImpl = vi.fn(async () => new Response('down', { status: 503 }));
    const client = makeClient(fetchImpl as unknown as typeof fetch, {
      maxRetries: 0,
      circuitThreshold: 2,
    });

    await expect(client.call('/status', {}, schema)).rejects.toThrow(RpcError);
    await expect(client.call('/status', {}, schema)).rejects.toThrow(RpcError);
    expect(client.isCircuitOpen()).toBe(true);

    const callsBefore = fetchImpl.mock.calls.length;
    await expect(client.call('/status', {}, schema)).rejects.toThrow(CircuitOpenError);
    expect(fetchImpl.mock.calls.length).toBe(callsBefore);
  });

  it('isolates chains: one failing client does not affect another', async () => {
    const failing = makeClient(
      vi.fn(async () => new Response('down', { status: 503 })) as unknown as typeof fetch,
      { maxRetries: 0, circuitThreshold: 1 },
    );
    const healthy = makeClient(
      vi.fn(async () => jsonResponse({ result: { ok: true } })) as unknown as typeof fetch,
    );

    await expect(failing.call('/status', {}, schema)).rejects.toThrow();
    expect(failing.isCircuitOpen()).toBe(true);
    await expect(healthy.call('/status', {}, schema)).resolves.toEqual({ ok: true });
    expect(healthy.isCircuitOpen()).toBe(false);
  });

  it('caps in-flight requests at the configured concurrency', async () => {
    let concurrent = 0;
    let peak = 0;
    const fetchImpl = vi.fn(async () => {
      concurrent += 1;
      peak = Math.max(peak, concurrent);
      await new Promise((r) => setTimeout(r, 5));
      concurrent -= 1;
      return jsonResponse({ result: { ok: true } });
    });
    const client = makeClient(fetchImpl as unknown as typeof fetch, { concurrency: 2 });

    await Promise.all(Array.from({ length: 8 }, () => client.call('/status', {}, schema)));
    expect(peak).toBeLessThanOrEqual(2);
    expect(fetchImpl).toHaveBeenCalledTimes(8);
  });

  it('sends query params on the request URL', async () => {
    const fetchImpl = vi.fn(async (url: URL) => {
      expect(url.searchParams.get('page')).toBe('3');
      return jsonResponse({ result: { ok: true } });
    });
    const client = makeClient(fetchImpl as unknown as typeof fetch);
    await client.call('/tx_search', { page: '3' }, schema);
  });
});

describe('backoffMs', () => {
  it('grows with attempt number', () => {
    const fixed = () => 1;
    expect(backoffMs(1, fixed)).toBeGreaterThan(backoffMs(0, fixed));
    expect(backoffMs(3, fixed)).toBeGreaterThan(backoffMs(2, fixed));
  });

  it('is capped so a long outage still retries promptly', () => {
    expect(backoffMs(20, () => 1)).toBeLessThanOrEqual(15_000);
  });

  it('applies jitter rather than a fixed schedule', () => {
    expect(backoffMs(4, () => 0)).toBeLessThan(backoffMs(4, () => 1));
  });
});

describe('RpcClient error classification', () => {
  it('does not retry a 5xx carrying a JSON-RPC error envelope', async () => {
    // The node answered and refused: Osmosis returns this for heights its tx
    // index does not cover. Retrying burns the budget and still fails.
    const body = JSON.stringify({
      jsonrpc: '2.0',
      error: { code: -32603, message: 'Internal error', data: 'runtime error: invalid memory address or nil pointer dereference' },
    });
    const fetchImpl = vi.fn(async () => new Response(body, { status: 500 }));
    const client = makeClient(fetchImpl as unknown as typeof fetch, { maxRetries: 5 });

    await expect(client.call('/tx_search', {}, schema)).rejects.toThrow(RpcError);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it('still retries a 5xx from the proxy, which carries no envelope', async () => {
    const fetchImpl = vi
      .fn()
      .mockResolvedValueOnce(new Response('<html>502 Bad Gateway</html>', { status: 502 }))
      .mockResolvedValueOnce(jsonResponse({ result: { ok: true } }));
    const client = makeClient(fetchImpl as unknown as typeof fetch, { maxRetries: 3 });

    await expect(client.call('/status', {}, schema)).resolves.toEqual({ ok: true });
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });
});
