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
  readonly corsOrigin: string;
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
    corsOrigin: env.CORS_ORIGIN ?? '*',
  };
}

function parseRole(value: string): Role {
  if (!(ROLES as readonly string[]).includes(value)) {
    throw new InvalidEnvError('ROLE', value, ROLES.join(' | '));
  }
  return value as Role;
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

function optionalPositiveInt(env: NodeJS.ProcessEnv, name: string): number | null {
  const raw = env[name];
  if (raw === undefined || raw === '') return null;
  const parsed = Number(raw);
  if (!Number.isInteger(parsed) || parsed <= 0) {
    throw new InvalidEnvError(name, raw, 'a positive integer');
  }
  return parsed;
}
