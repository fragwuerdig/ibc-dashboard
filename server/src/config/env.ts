/**
 * Environment resolution. Required values fail at startup with a named error
 * rather than surfacing as an undefined deep inside a query.
 */

export type Role = 'api' | 'ingest' | 'both';

export interface AppConfig {
  readonly role: Role;
  readonly databaseUrl: string;
  readonly rpcConcurrency: number;
  readonly rpcMaxRetries: number;
  readonly backfillWindow: number;
  readonly backfillStopHeight: number | null;
  readonly port: number;
  readonly host: string;
  readonly corsOrigin: string;
  readonly priceRefreshSeconds: number;
  /** Decimals change about never, so this is deliberately slow. */
  readonly denomRegistryRefreshSeconds: number;
  readonly denomRegistryUrl: string | null;
  readonly priceApiUrl: string | null;
  /** Root of the raw transaction archive, the source of truth every derived
   *  table is rebuilt from. */
  readonly archiveDir: string;
}

export class MissingEnvError extends Error {
  constructor(name: string) {
    super(`Missing required environment variable: ${name}`);
    this.name = 'MissingEnvError';
  }
}

export class InvalidEnvError extends Error {
  constructor(name: string, value: string, expected: string) {
    super(`Invalid environment variable ${name}=${JSON.stringify(value)}; expected ${expected}`);
    this.name = 'InvalidEnvError';
  }
}

const ROLES: readonly Role[] = ['api', 'ingest', 'both'];

export function loadConfig(env: NodeJS.ProcessEnv = process.env): AppConfig {
  return {
    role: parseRole(env.ROLE ?? 'both'),
    databaseUrl: required(env, 'DATABASE_URL'),
    rpcConcurrency: positiveInt(env, 'RPC_CONCURRENCY', 4),
    rpcMaxRetries: positiveInt(env, 'RPC_MAX_RETRIES', 5),
    backfillWindow: positiveInt(env, 'BACKFILL_WINDOW', 10_000),
    backfillStopHeight: optionalPositiveInt(env, 'BACKFILL_STOP_HEIGHT'),
    port: positiveInt(env, 'PORT', 8080),
    host: parseHost(env.HOST ?? '0.0.0.0'),
    corsOrigin: env.CORS_ORIGIN ?? '*',
    priceRefreshSeconds: positiveInt(env, 'PRICE_REFRESH_SECONDS', 300),
    denomRegistryRefreshSeconds: positiveInt(env, 'DENOM_REGISTRY_REFRESH_SECONDS', 21_600),
    denomRegistryUrl:
      env.DENOM_REGISTRY_URL === undefined || env.DENOM_REGISTRY_URL === ''
        ? null
        : env.DENOM_REGISTRY_URL,
    priceApiUrl: env.PRICE_API_URL === undefined || env.PRICE_API_URL === '' ? null : env.PRICE_API_URL,
    archiveDir: nonEmpty(env, 'ARCHIVE_DIR', '/archive'),
  };
}

function parseRole(value: string): Role {
  if (!(ROLES as readonly string[]).includes(value)) {
    throw new InvalidEnvError('ROLE', value, ROLES.join(' | '));
  }
  return value as Role;
}

/**
 * The interface the API binds to. `0.0.0.0` accepts from anywhere the
 * container can be reached, `127.0.0.1` restricts to loopback, and an
 * internal address such as `10.18.24.5` keeps the listener off other
 * interfaces. The port stays in PORT -- a combined `host:port` here is the
 * likely mistake, so it gets its own message.
 */
function parseHost(value: string): string {
  if (value === '' || /\s/.test(value)) {
    throw new InvalidEnvError('HOST', value, 'an address or hostname to bind to');
  }
  if (/^(\d{1,3}\.){3}\d{1,3}:\d+$/.test(value)) {
    throw new InvalidEnvError('HOST', value, 'an address without a port (set the port in PORT)');
  }
  return value;
}

function required(env: NodeJS.ProcessEnv, name: string): string {
  const value = env[name];
  if (value === undefined || value === '') throw new MissingEnvError(name);
  return value;
}

function positiveInt(env: NodeJS.ProcessEnv, name: string, fallback: number): number {
  const raw = env[name];
  if (raw === undefined || raw === '') return fallback;
  const parsed = Number(raw);
  if (!Number.isInteger(parsed) || parsed <= 0) {
    throw new InvalidEnvError(name, raw, 'a positive integer');
  }
  return parsed;
}

function nonEmpty(env: NodeJS.ProcessEnv, name: string, fallback: string): string {
  const raw = env[name];
  if (raw === undefined || raw === '') return fallback;
  if (/\s/.test(raw)) throw new InvalidEnvError(name, raw, 'a path without whitespace');
  return raw.endsWith('/') && raw !== '/' ? raw.slice(0, -1) : raw;
}

function parseBoolean(env: NodeJS.ProcessEnv, name: string, fallback: boolean): boolean {
  const raw = env[name];
  if (raw === undefined || raw === '') return fallback;
  if (raw === 'true' || raw === '1') return true;
  if (raw === 'false' || raw === '0') return false;
  throw new InvalidEnvError(name, raw, 'true | false | 1 | 0');
}

function optionalPositiveInt(env: NodeJS.ProcessEnv, name: string): number | null {
  const raw = env[name];
  if (raw === undefined || raw === '') return null;
  const parsed = Number(raw);
  if (!Number.isInteger(parsed) || parsed <= 0) {
    throw new InvalidEnvError(name, raw, 'a positive integer');
  }
  return parsed;
}
