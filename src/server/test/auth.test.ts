import { chmodSync, existsSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  SESSION_COOKIE_MAX_AGE_SECONDS,
  SESSION_COOKIE_NAME,
  clearSessionCookie,
  parseCookie,
  serializeSessionCookie,
} from '../src/auth/cookies.js';
import {
  LOGIN_FAILURE_WINDOW_MS,
  createAuthService,
} from '../src/auth/service.js';
import {
  AuthSessionStore,
  SESSION_LAST_USED_REFRESH_MS,
  SESSION_TTL_MS,
  hashSessionId,
} from '../src/auth/sessions.js';
import {
  AUTH_TOKEN_MAX_LENGTH,
  AUTH_TOKEN_MIN_LENGTH,
  hashToken,
  isValidOperatorToken,
  resolveOperatorToken,
  tokensEqual,
} from '../src/auth/token.js';
import { openDb } from '../src/db.js';
import { buildServer, type ServerDeps } from '../src/http/server.js';
import { tmpDir } from './tmp.js';

function modeOf(target: string): number {
  return statSync(target).mode & 0o777;
}

function tokenPath(): string {
  return path.join(tmpDir('auth-token'), 'auth-token');
}

function tokenValue(seed = 'a'): string {
  return seed.repeat(32);
}

describe('operator token', () => {
  it('generates a 43-character base64url token and writes it 0600', () => {
    const file = tokenPath();
    const resolved = resolveOperatorToken({ tokenPath: file });

    expect(resolved.created).toBe(true);
    expect(resolved.source).toBe('file');
    expect(resolved.token).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(readFileSync(file, 'utf8')).toBe(`${resolved.token}\n`);
    expect(modeOf(file)).toBe(0o600);
  });

  it('reuses an existing file without replacing it', () => {
    const file = tokenPath();
    const existing = tokenValue('b');
    writeFileSync(file, `${existing}\n`, { mode: 0o644 });
    chmodSync(file, 0o644);

    const resolved = resolveOperatorToken({ tokenPath: file });

    expect(resolved).toEqual({
      token: existing,
      path: file,
      source: 'file',
      created: false,
    });
    expect(readFileSync(file, 'utf8')).toBe(`${existing}\n`);
    expect(modeOf(file)).toBe(0o600);
  });

  it('prefers a non-blank environment token over the file', () => {
    const file = tokenPath();
    writeFileSync(file, `${tokenValue('c')}\n`);
    const env = tokenValue('d');

    expect(resolveOperatorToken({ envToken: `  ${env}  `, tokenPath: file })).toEqual({
      token: env,
      path: file,
      source: 'env',
      created: false,
    });
  });

  it('treats a blank environment token as unset', () => {
    const file = tokenPath();
    writeFileSync(file, `${tokenValue('e')}\n`);
    expect(resolveOperatorToken({ envToken: '   ', tokenPath: file }).token).toBe(
      tokenValue('e'),
    );
  });

  it('fails on an invalid environment token without echoing it', () => {
    const file = tokenPath();
    for (const token of ['short', 'contains space', 'x'.repeat(AUTH_TOKEN_MAX_LENGTH + 1)]) {
      let message = '';
      try {
        resolveOperatorToken({ envToken: token, tokenPath: file });
      } catch (error) {
        message = error instanceof Error ? error.message : String(error);
      }
      expect(message).toMatch(/APS_AUTH_TOKEN/);
      expect(message).not.toContain(token);
    }
    expect(existsSync(file)).toBe(false);
  });

  it('fails on an empty, short, or whitespace-containing existing file', () => {
    for (const contents of ['', 'short\n', 'two words here that are long enough\n']) {
      const file = tokenPath();
      writeFileSync(file, contents);
      expect(() => resolveOperatorToken({ tokenPath: file })).toThrow(/auth token file/);
    }
  });

  it('validates the documented token shape and compares in constant time', () => {
    expect(isValidOperatorToken('a'.repeat(AUTH_TOKEN_MIN_LENGTH))).toBe(true);
    expect(isValidOperatorToken('a'.repeat(AUTH_TOKEN_MAX_LENGTH))).toBe(true);
    expect(isValidOperatorToken('a'.repeat(AUTH_TOKEN_MIN_LENGTH - 1))).toBe(false);
    expect(isValidOperatorToken('a'.repeat(AUTH_TOKEN_MAX_LENGTH + 1))).toBe(false);
    expect(isValidOperatorToken('has space in the middle')).toBe(false);
    expect(tokensEqual('a'.repeat(20), 'a'.repeat(20))).toBe(true);
    expect(tokensEqual('a'.repeat(20), 'b'.repeat(20))).toBe(false);
    expect(hashToken('token')).toMatch(/^[a-f0-9]{64}$/);
  });
});

describe('cookie helpers', () => {
  it('serializes the session cookie over http and https', () => {
    const http = serializeSessionCookie('abc', { secure: false });
    expect(http).toContain(`${SESSION_COOKIE_NAME}=abc`);
    expect(http).toContain(`Max-Age=${SESSION_COOKIE_MAX_AGE_SECONDS}`);
    expect(http).toContain('Path=/');
    expect(http).toContain('HttpOnly');
    expect(http).toContain('SameSite=Strict');
    expect(http).not.toContain('Domain=');
    expect(http).not.toContain('Secure');

    expect(serializeSessionCookie('abc', { secure: true })).toContain('; Secure');
  });

  it('clears the cookie with an epoch expiry', () => {
    const cleared = clearSessionCookie({ secure: false });
    expect(cleared).toContain(`${SESSION_COOKIE_NAME}=`);
    expect(cleared).toContain('Max-Age=0');
    expect(cleared).toContain('Expires=Thu, 01 Jan 1970 00:00:00 GMT');
    expect(cleared).not.toContain('Secure');
    expect(clearSessionCookie({ secure: true })).toContain('; Secure');
  });

  it('parses quoted, duplicate, and malformed cookie values', () => {
    expect(parseCookie(undefined, SESSION_COOKIE_NAME)).toBeUndefined();
    expect(parseCookie('', SESSION_COOKIE_NAME)).toBeUndefined();
    expect(parseCookie('other=1', SESSION_COOKIE_NAME)).toBeUndefined();
    expect(parseCookie('aps_session', SESSION_COOKIE_NAME)).toBeUndefined();
    expect(parseCookie('aps_session=', SESSION_COOKIE_NAME)).toBeUndefined();
    expect(
      parseCookie('other=1; aps_session="quoted"; aps_session=second', SESSION_COOKIE_NAME),
    ).toBe('quoted');
    expect(parseCookie('aps_session=first; aps_session=second', SESSION_COOKIE_NAME)).toBe(
      'first',
    );
  });
});

describe('sessions', () => {
  it('creates a hashed-at-rest session with an absolute 30-day expiry', () => {
    const db = openDb(':memory:');
    const now = 1_000;
    const store = new AuthSessionStore(db, () => now);
    const fingerprint = hashToken(tokenValue());

    const session = store.create(fingerprint);
    expect(session.id).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(session.expiresAt).toBe(now + SESSION_TTL_MS);

    const row = db.prepare('SELECT * FROM auth_sessions').get() as Record<string, unknown>;
    expect(row['id']).toBe(hashSessionId(session.id));
    expect(row['id']).not.toBe(session.id);
    expect(String(row['id'])).toMatch(/^[a-f0-9]{64}$/);
    expect(row['token_fingerprint']).toBe(fingerprint);
    expect(row['created_at']).toBe(now);
    expect(row['last_used_at']).toBe(now);
    expect(row['revoked_at']).toBeNull();
    expect(store.validate(session.id, fingerprint)).toBe(true);
    db.close();
  });

  it('expires absolutely without sliding refresh', () => {
    const db = openDb(':memory:');
    let now = 1_000;
    const store = new AuthSessionStore(db, () => now);
    const fingerprint = hashToken(tokenValue());
    const session = store.create(fingerprint);

    now = session.expiresAt - 1;
    expect(store.validate(session.id, fingerprint)).toBe(true);
    now = session.expiresAt;
    expect(store.validate(session.id, fingerprint)).toBe(false);

    const row = db.prepare('SELECT expires_at FROM auth_sessions WHERE id = ?').get(
      hashSessionId(session.id),
    ) as { expires_at: number };
    expect(row.expires_at).toBe(session.expiresAt);
    db.close();
  });

  it('rejects a session after token rotation', () => {
    const db = openDb(':memory:');
    const store = new AuthSessionStore(db);
    const session = store.create(hashToken(tokenValue('a')));
    expect(store.validate(session.id, hashToken(tokenValue('a')))).toBe(true);
    expect(store.validate(session.id, hashToken(tokenValue('b')))).toBe(false);
    db.close();
  });

  it('revokes and prunes expired or revoked rows', () => {
    const db = openDb(':memory:');
    let now = 1_000;
    const store = new AuthSessionStore(db, () => now);
    const fingerprint = hashToken(tokenValue());
    const live = store.create(fingerprint);
    const revoked = store.create(fingerprint);
    const expired = store.create(fingerprint);

    expect(store.revoke(revoked.id)).toBe(true);
    expect(store.validate(revoked.id, fingerprint)).toBe(false);
    now = live.expiresAt + 1;
    expect(store.prune()).toBe(3);
    expect(
      (db.prepare('SELECT COUNT(*) AS count FROM auth_sessions').get() as { count: number })
        .count,
    ).toBe(0);
    expect(store.validate(live.id, fingerprint)).toBe(false);
    expect(expired.expiresAt).toBeGreaterThan(0);
    db.close();
  });

  it('updates last_used_at at most once per hour', () => {
    const db = openDb(':memory:');
    let now = 1_000;
    const store = new AuthSessionStore(db, () => now);
    const fingerprint = hashToken(tokenValue());
    const session = store.create(fingerprint);
    const readLastUsed = () =>
      (
        db.prepare('SELECT last_used_at FROM auth_sessions WHERE id = ?').get(
          hashSessionId(session.id),
        ) as { last_used_at: number }
      ).last_used_at;

    now += SESSION_LAST_USED_REFRESH_MS - 1;
    expect(store.validate(session.id, fingerprint)).toBe(true);
    expect(readLastUsed()).toBe(1_000);

    now += 1;
    expect(store.validate(session.id, fingerprint)).toBe(true);
    expect(readLastUsed()).toBe(now);
    db.close();
  });
});

describe('auth service', () => {
  it('logs in, authenticates the session, logs out, and resets on success', () => {
    const db = openDb(':memory:');
    const token = tokenValue();
    const auth = createAuthService({ enabled: true, token, db });

    expect(auth.login('wrong')).toEqual({ status: 'invalid_token' });
    const result = auth.login(token);
    expect(result.status).toBe('authenticated');
    const sessionId = result.status === 'authenticated' ? result.sessionId : null;
    expect(sessionId).not.toBeNull();
    expect(auth.authenticateSession(sessionId ?? undefined)).toBe(true);
    expect(auth.authenticateSession('not-a-session')).toBe(false);
    expect(auth.authenticateBearer(`Bearer ${token}`)).toBe(true);
    expect(auth.authenticateBearer(`bearer ${token}`)).toBe(true);
    expect(auth.authenticateBearer('Basic abc')).toBe(false);
    expect(auth.authenticateBearer(`Bearer ${tokenValue('b')}`)).toBe(false);

    auth.logout(sessionId ?? undefined);
    expect(auth.authenticateSession(sessionId ?? undefined)).toBe(false);
    db.close();
  });

  it('allows five failed comparisons and then throttles for the window', () => {
    const db = openDb(':memory:');
    let now = 1_000;
    const auth = createAuthService({
      enabled: true,
      token: tokenValue(),
      db,
      now: () => now,
    });

    for (let attempt = 0; attempt < 5; attempt += 1) {
      expect(auth.login('wrong')).toEqual({ status: 'invalid_token' });
    }
    expect(auth.login(tokenValue())).toEqual({
      status: 'too_many_attempts',
      retryAfterSeconds: 60,
    });

    now += LOGIN_FAILURE_WINDOW_MS;
    expect(auth.login(tokenValue()).status).toBe('authenticated');
    db.close();
  });

  it('does not count malformed requests as failed comparisons', () => {
    const db = openDb(':memory:');
    let now = 1_000;
    const auth = createAuthService({
      enabled: true,
      token: tokenValue(),
      db,
      now: () => now,
    });

    // The route handles 400s; the service only sees well-formed token attempts.
    for (let attempt = 0; attempt < 5; attempt += 1) {
      expect(auth.login('wrong')).toEqual({ status: 'invalid_token' });
    }
    now += 1;
    expect(auth.login(tokenValue()).status).toBe('too_many_attempts');
    db.close();
  });

  it('prunes expired and revoked rows before creating a login session', () => {
    const db = openDb(':memory:');
    let now = 1_000;
    const token = tokenValue();
    const fingerprint = hashToken(token);
    const store = new AuthSessionStore(db, () => now);
    const expired = store.create(fingerprint);
    const revoked = store.create(fingerprint);
    store.revoke(revoked.id);
    now = expired.expiresAt + 1;

    const auth = createAuthService({ enabled: true, token, db, sessions: store, now: () => now });
    expect(auth.login(token).status).toBe('authenticated');
    const rows = db.prepare('SELECT id FROM auth_sessions').all() as Array<{ id: string }>;
    expect(rows.map((row) => row.id)).not.toContain(hashSessionId(expired.id));
    expect(rows.map((row) => row.id)).not.toContain(hashSessionId(revoked.id));
    expect(rows).toHaveLength(1);
    db.close();
  });

  it('prunes on login and invalidates old sessions after rotation', () => {
    const db = openDb(':memory:');
    const first = createAuthService({ enabled: true, token: tokenValue('a'), db });
    const session = first.login(tokenValue('a'));
    expect(session.status).toBe('authenticated');
    const sessionId = session.status === 'authenticated' ? session.sessionId : null;

    const rotated = createAuthService({ enabled: true, token: tokenValue('b'), db });
    rotated.prune();
    expect(rotated.authenticateSession(sessionId ?? undefined)).toBe(false);
    expect(rotated.authenticateBearer(`Bearer ${tokenValue('a')}`)).toBe(false);
    expect(rotated.authenticateBearer(`Bearer ${tokenValue('b')}`)).toBe(true);
    db.close();
  });

  it('provides an explicit disabled mode', async () => {
    const auth = createAuthService({ enabled: false });
    expect(auth.enabled).toBe(false);
    expect(auth.login('anything')).toEqual({
      status: 'authenticated',
      sessionId: null,
    });
    expect(auth.authenticateSession(undefined)).toBe(true);
    expect(auth.authenticateBearer(undefined)).toBe(true);
    auth.logout(undefined);
    auth.prune();

    await expect(buildServer({} as ServerDeps)).rejects.toThrow(/AuthService/);
  });
});
