import { parseSessionCookie } from './cookies.js';
import type { SessionStore } from './sessions.js';
import { fingerprintToken, tokensEqual } from './token.js';

const LOGIN_WINDOW_MS = 60_000;
const MAX_LOGIN_FAILURES = 5;
const LOGIN_RETRY_AFTER_SECONDS = 60;

export type LoginResult =
  | { status: 'ok'; sessionId: string | null }
  | { status: 'invalid' }
  | { status: 'throttled'; retryAfterSeconds: number };

export interface AuthServiceOptions {
  /** False only for the explicit test/no-auth escape hatch. */
  enabled: boolean;
  store?: SessionStore | null;
  /** Current operator token; required when enabled. */
  token?: string | null;
  now?: () => number;
}

/**
 * One operator credential: constant-time token checks, a short global login
 * throttle, and opaque browser sessions backed by `SessionStore`.
 */
export class AuthService {
  readonly enabled: boolean;
  private readonly store: SessionStore | null;
  private readonly token: string | null;
  private readonly tokenFingerprint: string | null;
  private readonly now: () => number;
  private failures: number[] = [];

  constructor(options: AuthServiceOptions) {
    this.enabled = options.enabled;
    this.store = options.store ?? null;
    this.token = options.token ?? null;
    this.tokenFingerprint = this.token === null ? null : fingerprintToken(this.token);
    this.now = options.now ?? Date.now;
  }

  authenticateSession(rawId: string | null): boolean {
    if (!this.enabled || this.store === null || this.tokenFingerprint === null) return false;
    return this.store.validate(rawId ?? '', this.tokenFingerprint);
  }

  authenticateBearer(header: string | undefined): boolean {
    if (!this.enabled || this.token === null) return false;
    const match = /^Bearer +(.+)$/i.exec(header?.trim() ?? '');
    if (match === null) return false;
    return tokensEqual(match[1]!.trim(), this.token);
  }

  /** API requests accept either the browser cookie or a bearer header. */
  authenticateApi(
    cookieHeader: string | null | undefined,
    authorization: string | undefined,
  ): boolean {
    if (this.authenticateSession(parseSessionCookie(cookieHeader ?? undefined))) return true;
    return this.authenticateBearer(authorization);
  }

  login(candidate: string): LoginResult {
    if (!this.enabled) return { status: 'ok', sessionId: null };

    const now = this.now();
    this.failures = this.failures.filter((at) => now - at < LOGIN_WINDOW_MS);
    if (this.failures.length >= MAX_LOGIN_FAILURES) {
      return { status: 'throttled', retryAfterSeconds: LOGIN_RETRY_AFTER_SECONDS };
    }
    if (this.token === null || !tokensEqual(candidate, this.token)) {
      this.failures.push(now);
      return { status: 'invalid' };
    }

    this.failures = [];
    if (this.store === null || this.tokenFingerprint === null) {
      return { status: 'invalid' };
    }
    this.store.prune();
    const session = this.store.create(this.tokenFingerprint);
    return { status: 'ok', sessionId: session.id };
  }

  logout(rawId: string | null): void {
    if (!this.enabled || this.store === null || rawId === null) return;
    this.store.revoke(rawId);
  }

  prune(): void {
    if (!this.enabled || this.store === null) return;
    this.store.prune();
  }
}
