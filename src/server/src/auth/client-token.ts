import { existsSync, readFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { readNonEmptyEnv } from '../env.js';

/** Environment names that may carry the operator token. `APS_*` wins. */
export const AUTH_TOKEN_ENV_NAMES = ['APS_AUTH_TOKEN', 'SBOX_AUTH_TOKEN'] as const;

export interface AuthTokenSource {
  token: string;
  /** Where the token came from; useful for diagnostics without printing the value. */
  source: 'env' | 'file';
}

export interface AuthTokenOptions {
  env?: NodeJS.ProcessEnv;
  dataDir?: string;
  home?: string;
  exists?: (file: string) => boolean;
  readFile?: (file: string) => string;
}

/** A source that resolves the current token and can force a file re-read on rotation. */
export interface AuthTokenProvider {
  token(): AuthTokenSource | null;
  refresh(): AuthTokenSource | null;
  tokenPath(): string;
}

/** The data directory the brain would use for `<dataDir>/auth-token`. */
export function resolveDataDir(
  env: NodeJS.ProcessEnv = process.env,
  home = os.homedir(),
  exists: (file: string) => boolean = existsSync,
): string {
  const explicit = readNonEmptyEnv(env, 'DATA_DIR');
  if (explicit !== undefined) return explicit;

  const canonical = path.join(home, '.agent-process-segments');
  if (exists(canonical)) return canonical;
  const legacy = path.join(home, '.sandbox-harness');
  if (exists(legacy)) return legacy;
  return canonical;
}

export function authTokenPath(dataDir: string): string {
  return path.join(dataDir, 'auth-token');
}

/** Read the token file only; missing or blank means no token. */
export function readAuthTokenFile(options: AuthTokenOptions = {}): AuthTokenSource | null {
  const env = options.env ?? process.env;
  const dataDir = options.dataDir ?? resolveDataDir(env, options.home, options.exists);
  const file = authTokenPath(dataDir);
  const exists = options.exists ?? existsSync;
  if (!exists(file)) return null;

  let raw: string;
  try {
    raw = (options.readFile ?? ((target) => readFileSync(target, 'utf8')))(file);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code ?? 'unknown';
    throw new Error(`could not read the operator auth token at ${file} (${code})`, {
      cause: error,
    });
  }
  const token = raw.trim();
  return token === '' ? null : { token, source: 'file' };
}

/**
 * Resolve the token the same way the brain does: a non-blank `APS_AUTH_TOKEN`
 * (or its legacy `SBOX_AUTH_TOKEN` alias) first, then `<dataDir>/auth-token`.
 * Errors name the path or variable, never the value.
 */
export function resolveAuthToken(options: AuthTokenOptions = {}): AuthTokenSource | null {
  const env = options.env ?? process.env;
  const fromEnv = readNonEmptyEnv(env, 'AUTH_TOKEN')?.trim();
  if (fromEnv !== undefined && fromEnv !== '') return { token: fromEnv, source: 'env' };
  return readAuthTokenFile(options);
}

export class AuthTokenError extends Error {
  constructor(readonly tokenPath: string) {
    super(
      `no operator auth token: set APS_AUTH_TOKEN or create ${tokenPath} with mode 0600`,
    );
    this.name = 'AuthTokenError';
  }
}

export function requireAuthToken(options: AuthTokenOptions = {}): AuthTokenSource {
  const resolved = resolveAuthToken(options);
  if (resolved !== null) return resolved;
  const env = options.env ?? process.env;
  throw new AuthTokenError(
    authTokenPath(options.dataDir ?? resolveDataDir(env, options.home, options.exists)),
  );
}

/** Remove the token from a child environment; the value must never reach an agent shell. */
export function scrubAuthTokenEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const clean = { ...env };
  for (const name of AUTH_TOKEN_ENV_NAMES) delete clean[name];
  return clean;
}

/** Build the provider used by the MCP proxy. */
export function createAuthTokenProvider(options: AuthTokenOptions = {}): AuthTokenProvider {
  const env = options.env ?? process.env;
  const dataDir = options.dataDir ?? resolveDataDir(env, options.home, options.exists);
  const tokenOptions: AuthTokenOptions = { ...options, env, dataDir };
  return {
    token: () => resolveAuthToken(tokenOptions),
    refresh: () => readAuthTokenFile(tokenOptions),
    tokenPath: () => authTokenPath(dataDir),
  };
}
