import {
  chmodSync,
  mkdirSync,
  readFileSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { tmpDir } from './tmp.js';
import { AuthService } from '../src/auth/service.js';
import { SessionStore, SESSION_TTL_MS } from '../src/auth/sessions.js';
import {
  generateToken,
  fingerprintToken,
  loadOrCreateToken,
  sha256Hex,
  tokensEqual,
} from '../src/auth/token.js';
import {
  parseSessionCookie,
  serializeClearedSessionCookie,
  serializeSessionCookie,
} from '../src/auth/cookies.js';
import { openDb } from '../src/db.js';

const TOKEN = 'a'.repeat(43);

function clock(start = 1_700_000_000_000): {
  now: () => number;
  advance: (ms: number) => void;
} {
  let current = start;
  return {
    now: () => current,
    advance: (ms: number) => {
      current += ms;
    },
  };
}

function modeOf(target: string): number {
  return statSync(target).mode & 0o777;
}

function tempTokenPath(): string {
  return path.join(tmpDir('auth-token'), 'data', 'auth-token');
}

describe('operator token', () => {
  it('generates a 43-character base64url token', () => {
    const token = generateToken();
    expect(token).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(generateToken()).not.toBe(token);
  });

  it('hashes and compares tokens without exposing the value', () => {
    expect(fingerprintToken(TOKEN)).toBe(sha256Hex(TOKEN));
    expect(fingerprintToken(TOKEN)).toMatch(/^[0-9a-f]{64}$/);
    expect(tokensEqual(TOKEN, TOKEN)).toBe(true);
    expect(tokensEqual(TOKEN, `${TOKEN.slice(0, -1)}b`)).toBe(false);
  });

  it('creates a private token file exclusively and prints nothing itself', () => {
    const tokenPath = tempTokenPath();
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const loaded = loadOrCreateToken({ tokenPath });
      expect(loaded.created).toBe(true);
      expect(loaded.token).toMatch(/^[A-Za-z0-9_-]{43}$/);
      expect(readFileSync(tokenPath, 'utf8')).toBe(`${loaded.token}\n`);
      expect(modeOf(tokenPath)).toBe(0o600);
      expect(log).not.toHaveBeenCalled();
      expect(error).not.toHaveBeenCalled();
    } finally {
      log.mockRestore();
      error.mockRestore();
    }
  });

  it('prefers a non-blank environment token and does not create a file', () => {
    const tokenPath = tempTokenPath();
    const loaded = loadOrCreateToken({ envToken: `  ${TOKEN}  `, tokenPath });
    expect(loaded).toEqual({ token: TOKEN, path: tokenPath, created: false });
    expect(() => statSync(tokenPath)).toThrow();
  });

  it('falls through a blank environment token to the file', () => {
    const tokenPath = tempTokenPath();
    mkdirSync(path.dirname(tokenPath), { recursive: true });
    writeFileSync(tokenPath, `${TOKEN}\n`, { mode: 0o600 });
    expect(loadOrCreateToken({ envToken: '   ', tokenPath }).token).toBe(TOKEN);
  });

  it('never replaces an existing token and repairs its mode', () => {
    const tokenPath = tempTokenPath();
    mkdirSync(path.dirname(tokenPath), { recursive: true });
    writeFileSync(tokenPath, `${TOKEN}\n`, { mode: 0o644 });
    chmodSync(tokenPath, 0o644);
    const loaded = loadOrCreateToken({ tokenPath });
    expect(loaded).toEqual({ token: TOKEN, path: tokenPath, created: false });
    expect(readFileSync(tokenPath, 'utf8')).toBe(`${TOKEN}\n`);
    expect(modeOf(tokenPath)).toBe(0o600);
  });

  it('fails closed on an invalid existing file without replacing it', () => {
    const tokenPath = tempTokenPath();
    mkdirSync(path.dirname(tokenPath), { recursive: true });
    for (const contents of ['', 'short', 'a'.repeat(513), 'abc def ghi jkl mno']) {
      writeFileSync(tokenPath, contents, { mode: 0o600 });
      expect(() => loadOrCreateToken({ tokenPath })).toThrow(/invalid auth token file/);
      expect(readFileSync(tokenPath, 'utf8')).toBe(contents);
    }
  });

  it('rejects an invalid environment token without echoing it', () => {
    const tokenPath = tempTokenPath();
    for (const value of ['short', 'a'.repeat(513), 'abc def ghi jkl mno']) {
      let message = '';
      try {
        loadOrCreateToken({ envToken: value, tokenPath });
      } catch (error) {
        message = (error as Error).message;
      }
      expect(message).toMatch(/APS_AUTH_TOKEN/);
      expect(message).not.toContain(value);
    }
  });
});

describe('sessions', () => {
  it('creates a raw base64url id but stores only its sha256 digest', () => {
    const db = openDb(':memory:');
    const store = new SessionStore(db, () => 1_700_000_000_000);
    const created = store.create(fingerprintToken(TOKEN));
    expect(created.id).toMatch(/^[A-Za-z0-9_-]{43}$/);
    const row = db.prepare('SELECT * FROM auth_sessions').get() as {
      id: string;
      token_fingerprint: string;
      created_at: number;
      expires_at: number;
      last_used_at: number;
      revoked_at: number | null;
    };
    expect(row.id).toBe(sha256Hex(created.id));
    expect(row.id).toMatch(/^[0-9a-f]{64}$/);
    expect(row.token_fingerprint).toBe(fingerprintToken(TOKEN));
    expect(row.created_at).toBe(1_700_000_000_000);
    expect(row.expires_at).toBe(1_700_000_000_000 + SESSION_TTL_MS);
    expect(row.last_used_at).toBe(row.created_at);
    expect(row.revoked_at).toBeNull();
    expect(db.prepare('SELECT * FROM auth_sessions WHERE id = ?').get(created.id)).toBeUndefined();
    db.close();
  });

  it('validates a live session and rejects a rotated token', () => {
    const db = openDb(':memory:');
    const store = new SessionStore(db, () => 1_700_000_000_000);
    const created = store.create(fingerprintToken(TOKEN));
    expect(store.validate(created.id, fingerprintToken(TOKEN))).toBe(true);
    expect(store.validate(created.id, fingerprintToken('b'.repeat(43)))).toBe(false);
    expect(store.validate('missing', fingerprintToken(TOKEN))).toBe(false);
    db.close();
  });

  it('expires absolutely with no sliding refresh', () => {
    const db = openDb(':memory:');
    const time = clock();
    const store = new SessionStore(db, time.now);
    const created = store.create(fingerprintToken(TOKEN));
    time.advance(SESSION_TTL_MS - 1);
    expect(store.validate(created.id, fingerprintToken(TOKEN))).toBe(true);
    expect(
      (db.prepare('SELECT expires_at FROM auth_sessions WHERE id = ?').get(sha256Hex(created.id)) as {
        expires_at: number;
      }).expires_at,
    ).toBe(created.expiresAt);
    time.advance(1);
    expect(store.validate(created.id, fingerprintToken(TOKEN))).toBe(false);
    db.close();
  });

  it('revokes and prunes expired or revoked rows', () => {
    const db = openDb(':memory:');
    const time = clock();
    const store = new SessionStore(db, time.now);
    const live = store.create(fingerprintToken(TOKEN));
    const revoked = store.create(fingerprintToken(TOKEN));
    store.revoke(revoked.id);
    expect(store.validate(revoked.id, fingerprintToken(TOKEN))).toBe(false);
    expect(store.validate(live.id, fingerprintToken(TOKEN))).toBe(true);
    expect(store.prune()).toBe(1);
    expect(db.prepare('SELECT COUNT(*) AS n FROM auth_sessions').get()).toEqual({ n: 1 });

    time.advance(SESSION_TTL_MS);
    expect(store.prune()).toBe(1);
    expect(db.prepare('SELECT COUNT(*) AS n FROM auth_sessions').get()).toEqual({ n: 0 });
    db.close();
  });

  it('writes last_used_at at most once per hour', () => {
    const db = openDb(':memory:');
    const time = clock();
    const store = new SessionStore(db, time.now);
    const created = store.create(fingerprintToken(TOKEN));
    const read = () =>
      (db.prepare('SELECT last_used_at FROM auth_sessions WHERE id = ?').get(sha256Hex(created.id)) as {
        last_used_at: number;
      }).last_used_at;
    expect(read()).toBe(time.now());
    time.advance(3_600_000 - 1);
    expect(store.validate(created.id, fingerprintToken(TOKEN))).toBe(true);
    expect(read()).toBe(1_700_000_000_000);
    time.advance(1);
    expect(store.validate(created.id, fingerprintToken(TOKEN))).toBe(true);
    expect(read()).toBe(time.now());
    db.close();
  });
});

describe('session cookie', () => {
  it('parses the exact cookie, quoted values, and the first duplicate', () => {
    expect(parseSessionCookie(undefined)).toBeNull();
    expect(parseSessionCookie('')).toBeNull();
    expect(parseSessionCookie('other=1')).toBeNull();
    expect(parseSessionCookie('broken')).toBeNull();
    expect(parseSessionCookie('aps_session')).toBeNull();
    expect(parseSessionCookie('aps_session=')).toBeNull();
    expect(parseSessionCookie('aps_session=one; other=two')).toBe('one');
    expect(parseSessionCookie(' other=two ; aps_session="quoted" ; x=y')).toBe('quoted');
    expect(parseSessionCookie('aps_session=first; aps_session=second')).toBe('first');
    expect(parseSessionCookie('aps_session="unbalanced')).toBe('"unbalanced');
    expect(parseSessionCookie('aps_session=%2Fopaque')).toBe('%2Fopaque');
  });

  it('serializes http and https cookies without a Domain or token', () => {
    const http = serializeSessionCookie('abc', false);
    expect(http).toBe(
      'aps_session=abc; Max-Age=2592000; Path=/; HttpOnly; SameSite=Strict',
    );
    expect(http).not.toContain('Domain');
    const https = serializeSessionCookie('abc', true);
    expect(https).toBe(
      'aps_session=abc; Max-Age=2592000; Path=/; HttpOnly; SameSite=Strict; Secure',
    );
  });

  it('serializes a clearing cookie', () => {
    expect(serializeClearedSessionCookie(false)).toBe(
      'aps_session=; Max-Age=0; Expires=Thu, 01 Jan 1970 00:00:00 GMT; ' +
        'Path=/; HttpOnly; SameSite=Strict',
    );
    expect(serializeClearedSessionCookie(true)).toContain('; Secure');
  });
});

describe('auth service', () => {
  function enabledService(): {
    db: ReturnType<typeof openDb>;
    auth: AuthService;
    time: ReturnType<typeof clock>;
  } {
    const db = openDb(':memory:');
    const time = clock();
    const auth = new AuthService({
      enabled: true,
      store: new SessionStore(db, time.now),
      token: TOKEN,
      now: time.now,
    });
    return { db, auth, time };
  }

  it('accepts a valid bearer header case-insensitively and with extra spaces', () => {
    const { db, auth } = enabledService();
    expect(auth.authenticateBearer(`Bearer ${TOKEN}`)).toBe(true);
    expect(auth.authenticateBearer(`bearer ${TOKEN}`)).toBe(true);
    expect(auth.authenticateBearer(`BEARER    ${TOKEN}`)).toBe(true);
    expect(auth.authenticateBearer(`Bearer    ${TOKEN}`)).toBe(true);
    expect(auth.authenticateBearer(`Bearer ${TOKEN}x`)).toBe(false);
    expect(auth.authenticateBearer('Bearer')).toBe(false);
    expect(auth.authenticateBearer('Basic token')).toBe(false);
    expect(auth.authenticateBearer(undefined)).toBe(false);
    expect(db.prepare('SELECT COUNT(*) AS n FROM auth_sessions').get()).toEqual({ n: 0 });
    db.close();
  });

  it('does not create or touch a session for bearer auth', () => {
    const { db, auth, time } = enabledService();
    const login = auth.login(TOKEN);
    const id = login.status === 'ok' ? login.sessionId : null;
    const read = () =>
      db.prepare('SELECT last_used_at FROM auth_sessions WHERE id = ?').get(sha256Hex(id!)) as {
        last_used_at: number;
      };
    const before = read().last_used_at;
    time.advance(3_600_000);
    expect(auth.authenticateBearer(`Bearer ${TOKEN}`)).toBe(true);
    expect(read().last_used_at).toBe(before);
    expect(db.prepare('SELECT COUNT(*) AS n FROM auth_sessions').get()).toEqual({ n: 1 });
    db.close();
  });

  it('authenticates API requests with a cookie or a bearer token', () => {
    const { db, auth } = enabledService();
    const login = auth.login(TOKEN);
    expect(login.status).toBe('ok');
    const id = login.status === 'ok' ? login.sessionId : null;
    expect(id).not.toBeNull();
    expect(auth.authenticateApi(`aps_session=${id}`, undefined)).toBe(true);
    expect(auth.authenticateApi(undefined, `Bearer ${TOKEN}`)).toBe(true);
    expect(auth.authenticateApi('aps_session=bogus', `Bearer ${TOKEN}`)).toBe(true);
    expect(auth.authenticateApi('aps_session=bogus', 'Bearer wrong')).toBe(false);
    expect(auth.authenticateSession(id)).toBe(true);
    db.close();
  });

  it('creates a new session on every successful login', () => {
    const { db, auth } = enabledService();
    const first = auth.login(TOKEN);
    const second = auth.login(TOKEN);
    expect(first.status).toBe('ok');
    expect(second.status).toBe('ok');
    if (first.status === 'ok' && second.status === 'ok') {
      expect(first.sessionId).not.toBe(second.sessionId);
    }
    expect(db.prepare('SELECT COUNT(*) AS n FROM auth_sessions').get()).toEqual({ n: 2 });
    db.close();
  });

  it('throttles after five failed comparisons and recovers after the window', () => {
    const { db, auth, time } = enabledService();
    for (let i = 0; i < 5; i += 1) {
      expect(auth.login('wrong')).toEqual({ status: 'invalid' });
    }
    expect(auth.login(TOKEN)).toEqual({ status: 'throttled', retryAfterSeconds: 60 });
    time.advance(60_000);
    expect(auth.login(TOKEN).status).toBe('ok');
    db.close();
  });

  it('resets the failure counter on success and ignores a rolling window', () => {
    const { db, auth, time } = enabledService();
    for (let i = 0; i < 4; i += 1) auth.login('wrong');
    expect(auth.login(TOKEN).status).toBe('ok');
    for (let i = 0; i < 4; i += 1) auth.login('wrong');
    expect(auth.login(TOKEN).status).toBe('ok');
    for (let i = 0; i < 5; i += 1) auth.login('wrong');
    expect(auth.login(TOKEN).status).toBe('throttled');
    time.advance(60_001);
    expect(auth.login(TOKEN).status).toBe('ok');
    db.close();
  });

  it('revokes the current session on logout and is idempotent', () => {
    const { db, auth } = enabledService();
    const login = auth.login(TOKEN);
    const id = login.status === 'ok' ? login.sessionId : null;
    expect(auth.authenticateSession(id)).toBe(true);
    auth.logout(id);
    expect(auth.authenticateSession(id)).toBe(false);
    auth.logout(id);
    auth.logout(null);
    db.close();
  });

  it('reports disabled mode as open without creating a session', () => {
    const auth = new AuthService({ enabled: false });
    expect(auth.enabled).toBe(false);
    expect(auth.login(TOKEN)).toEqual({ status: 'ok', sessionId: null });
    expect(auth.authenticateApi(undefined, undefined)).toBe(false);
    expect(() => auth.logout(null)).not.toThrow();
    expect(() => auth.prune()).not.toThrow();
  });
});
