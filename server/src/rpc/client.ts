import type { ZodTypeAny, output } from 'zod';
import { logger } from '../log.js';

export class RpcError extends Error {
  constructor(
    message: string,
    readonly chainId: string,
    readonly retryable: boolean,
  ) {
    super(message);
    this.name = 'RpcError';
  }
}

export class CircuitOpenError extends Error {
  constructor(chainId: string, readonly until: number) {
    super(`RPC circuit open for ${chainId} until ${new Date(until).toISOString()}`);
    this.name = 'CircuitOpenError';
  }
}

export interface RpcClientOptions {
  chainId: string;
  baseUrl: string;
  concurrency: number;
  maxRetries: number;
  timeoutMs?: number;
  /** Consecutive failures before the chain's circuit opens. */
  circuitThreshold?: number;
  circuitCooldownMs?: number;
  fetchImpl?: typeof fetch;
  sleepImpl?: (ms: number) => Promise<void>;
}

const defaultSleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/**
 * One client per chain. Concurrency, retry budget, and the failure circuit are
 * all per instance, so a node that goes down stalls only its own chain -- the
 * other three keep progressing.
 */
export class RpcClient {
  readonly chainId: string;
  private readonly baseUrl: string;
  private readonly maxRetries: number;
  private readonly timeoutMs: number;
  private readonly circuitThreshold: number;
  private readonly circuitCooldownMs: number;
  private readonly fetchImpl: typeof fetch;
  private readonly sleep: (ms: number) => Promise<void>;

  private readonly limit: number;
  private inFlight = 0;
  private queue: Array<() => void> = [];

  private consecutiveFailures = 0;
  private circuitOpenUntil = 0;

  constructor(options: RpcClientOptions) {
    this.chainId = options.chainId;
    this.baseUrl = options.baseUrl;
    this.limit = Math.max(1, options.concurrency);
    this.maxRetries = Math.max(0, options.maxRetries);
    this.timeoutMs = options.timeoutMs ?? 120_000;
    this.circuitThreshold = options.circuitThreshold ?? 12;
    this.circuitCooldownMs = options.circuitCooldownMs ?? 30_000;
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.sleep = options.sleepImpl ?? defaultSleep;
  }

  get pendingCount(): number {
    return this.inFlight;
  }

  isCircuitOpen(now: number = Date.now()): boolean {
    return now < this.circuitOpenUntil;
  }

  async call<S extends ZodTypeAny>(
    path: string,
    params: Record<string, string>,
    schema: S,
  ): Promise<output<S>> {
    if (this.isCircuitOpen()) throw new CircuitOpenError(this.chainId, this.circuitOpenUntil);

    await this.acquire();
    try {
      return await this.callWithRetry(path, params, schema);
    } finally {
      this.release();
    }
  }

  private async callWithRetry<S extends ZodTypeAny>(
    path: string,
    params: Record<string, string>,
    schema: S,
  ): Promise<output<S>> {
    let lastError: unknown;

    for (let attempt = 0; attempt <= this.maxRetries; attempt++) {
      try {
        const result = await this.callOnce(path, params, schema);
        this.consecutiveFailures = 0;
        return result;
      } catch (error) {
        lastError = error;
        if (error instanceof RpcError && !error.retryable) {
          this.noteFailure();
          throw error;
        }
        if (attempt === this.maxRetries) break;
        await this.sleep(backoffMs(attempt));
      }
    }

    this.noteFailure();
    throw lastError;
  }

  private async callOnce<S extends ZodTypeAny>(
    path: string,
    params: Record<string, string>,
    schema: S,
  ): Promise<output<S>> {
    const url = new URL(this.baseUrl + path);
    for (const [key, value] of Object.entries(params)) url.searchParams.set(key, value);

    let response: Response;
    try {
      response = await this.fetchImpl(url, { signal: AbortSignal.timeout(this.timeoutMs) });
    } catch (error) {
      throw new RpcError(
        `${this.chainId} ${path}: ${error instanceof Error ? error.message : String(error)}`,
        this.chainId,
        true,
      );
    }

    const text = await response.text();

    if (!response.ok) {
      // 5xx and 429 are usually the proxy under load and worth retrying. But a
      // 5xx carrying a JSON-RPC error envelope is the node itself rejecting
      // the query deterministically -- Osmosis returns a nil pointer
      // dereference for heights its tx index does not cover. Retrying that
      // burns the whole budget with backoff on every attempt and still fails,
      // which turns isolating a bad range into an hours-long crawl.
      const nodeRejected = carriesRpcError(text);
      const retryable = !nodeRejected && (response.status >= 500 || response.status === 429);
      throw new RpcError(
        `${this.chainId} ${path}: HTTP ${response.status}: ${text.slice(0, 200)}`,
        this.chainId,
        retryable,
      );
    }

    let body: unknown;
    try {
      body = JSON.parse(text);
    } catch {
      // A truncated or HTML body is the proxy failing mid-response.
      throw new RpcError(
        `${this.chainId} ${path}: non-JSON response: ${text.slice(0, 200)}`,
        this.chainId,
        true,
      );
    }

    const envelope = body as { result?: unknown; error?: unknown };
    if (envelope.error !== undefined && envelope.error !== null) {
      throw new RpcError(
        `${this.chainId} ${path}: rpc error: ${JSON.stringify(envelope.error).slice(0, 200)}`,
        this.chainId,
        false,
      );
    }

    const parsed = schema.safeParse(envelope.result);
    if (!parsed.success) {
      throw new RpcError(
        `${this.chainId} ${path}: response failed validation: ${parsed.error.message.slice(0, 300)}`,
        this.chainId,
        true,
      );
    }
    return parsed.data;
  }

  private noteFailure(): void {
    this.consecutiveFailures += 1;
    if (this.consecutiveFailures >= this.circuitThreshold) {
      this.circuitOpenUntil = Date.now() + this.circuitCooldownMs;
      this.consecutiveFailures = 0;
      logger.warn('rpc circuit opened', {
        chain: this.chainId,
        cooldownMs: this.circuitCooldownMs,
      });
    }
  }

  private async acquire(): Promise<void> {
    if (this.inFlight < this.limit) {
      this.inFlight += 1;
      return;
    }
    await new Promise<void>((resolve) => this.queue.push(resolve));
    this.inFlight += 1;
  }

  private release(): void {
    this.inFlight -= 1;
    const next = this.queue.shift();
    if (next) next();
  }
}

/** True when a body is a JSON-RPC error envelope, meaning the node answered
 *  and refused rather than the request failing in transit. */
function carriesRpcError(text: string): boolean {
  try {
    const body = JSON.parse(text) as { error?: unknown };
    return body.error !== undefined && body.error !== null;
  } catch {
    return false;
  }
}

/** Exponential backoff with jitter, capped so a long outage still retries. */
export function backoffMs(attempt: number, random: () => number = Math.random): number {
  const base = Math.min(2 ** attempt * 500, 15_000);
  return Math.round(base * (0.5 + random() * 0.5));
}
