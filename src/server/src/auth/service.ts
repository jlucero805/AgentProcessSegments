import type { Db } from '../db.js';
import { digestToken, isValidOperatorToken, tokenDigestEquals } from './token.js';
import { AuthSessionStore } from './sessions.js';

export const LOGIN_FAILURE_WINDOW_MS = 60_000;
export const LOGIN_MAX_FAILURES = 5;

export type LoginResult =
  | { status: 'authenticated'; sessionId: string | null }
  | { status: 'invalid_token' }
  | { status: 'too_many_attempts'; retryAfterSeconds: number };

export interface AuthService {
  readonly enabled: boolean;
  login(token: string): LoginResult;
  authenticateSession(sessionId: string | undefined): boolean;
  authenticateBearer(authorization: string | undefined): boolean;
  logout(sessionId: string | undefined): void;
  prune(): void;
}

export interface AuthServiceOptions {
  enabled: boolean;
  /** Required when enabled; validated by the token loader before this point. */
  token?: string | null;
  /** Required when enabled. */
  db?: Db;
  /** Optional test seam; defaults to a store over `db` with the same clock. */
  sessions?: AuthSessionStore;
  now?: () => number;
}

interface OperatorAuthOptions {
  enabled: boolean;
  token: string | null;
  sessions: AuthSessionStore | null;
  now: () => number;
}

class OperatorAuthService implements AuthService {
  readonly enabled: boolean;
  private readonly tokenDigest: Buffer | null;
  private readonly fingerprint: string | null;
  private readonly sessions: AuthSessionStore | null;
  private readonly now: () => number;
  private failures: number[] = [];

  constructor(options: OperatorAuthOptions) {
    this.enabled = options.enabled;
    this.tokenDigest = options.token === null ? null : digestToken(options.token);
    this.fingerprint = this.tokenDigest?.toString('hex') ?? null;
    this.sessions = options.sessions;
    this.now = options.now;
  }

  login(token: string): LoginResult {
    if (!this.enabled) return { status: 'authenticated', sessionId: null };
    const now = this.now();
    this.failures = this.failures.filter((at) => now - at < LOGIN_FAILURE_WINDOW_MS);
    if (this.failures.length >= LOGIN_MAX_FAILURES) {
      return { status: 'too_many_attempts', retryAfterSeconds: 60 };
    }
    if (this.tokenDigest === null || !tokenDigestEquals(token, this.tokenDigest)) {
      this.failures.push(now);
      return { status: 'invalid_token' };
    }
    this.failures = [];
    this.sessions?.prune();
    const session = this.sessions?.create(this.fingerprint ?? '');
    return { status: 'authenticated', sessionId: session?.id ?? null };
  }

  authenticateSession(sessionId: string | undefined): boolean {
    if (!this.enabled) return true;
    if (sessionId === undefined || this.sessions === null || this.fingerprint === null) {
      return false;
    }
    return this.sessions.validate(sessionId, this.fingerprint);
  }

  authenticateBearer(authorization: string | undefined): boolean {
    if (!this.enabled) return true;
    if (authorization === undefined || this.tokenDigest === null) return false;
    const match = /^Bearer[ ]+(.+)$/i.exec(authorization.trim());
    if (match === null) return false;
    return tokenDigestEquals(match[1]!.trim(), this.tokenDigest);
  }

  logout(sessionId: string | undefined): void {
    if (!this.enabled || sessionId === undefined) return;
    this.sessions?.revoke(sessionId);
  }

  prune(): void {
    this.sessions?.prune();
  }
}

/** Build an explicit auth service. Missing enabled dependencies fail loudly. */
export function createAuthService(options: AuthServiceOptions): AuthService {
  const now = options.now ?? Date.now;
  if (!options.enabled) {
    return new OperatorAuthService({ enabled: false, token: null, sessions: null, now });
  }
  const token = options.token?.trim() ?? '';
  const sessions =
    options.sessions ?? (options.db === undefined ? null : new AuthSessionStore(options.db, now));
  if (!isValidOperatorToken(token) || sessions === null) {
    throw new Error('enabled auth requires a valid operator token and a database');
  }
  return new OperatorAuthService({ enabled: true, token, sessions, now });
}
