import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  authStatus,
  AuthTokenError,
  bearerHeaders,
  cookieHeader,
  generateAuthToken,
  isLoopbackBase,
  isLoopbackHost,
  loginForCookie,
  parseAuthCookie,
  requireAuthToken,
  resolveAuthToken,
  resolveDataDir,
  setBrowserCookie,
} from './auth.mjs';

const repoRoot = fileURLToPath(new URL('../..', import.meta.url));

function response(status, { body = null, headers = {} } = {}) {
  const map = new Map(Object.entries(headers));
  return {
    status,
    ok: status >= 200 && status < 300,
    headers: {
      get: (name) => map.get(name.toLowerCase()) ?? null,
      getSetCookie: () => headers['set-cookie'] ?? [],
    },
    async json() {
      return body;
    },
  };
}

test('resolveDataDir honors explicit env before canonical and legacy defaults', () => {
  assert.equal(
    resolveDataDir({ env: { APS_DATA_DIR: '/tmp/aps' }, home: '/home/me', exists: () => false }),
    '/tmp/aps',
  );
  assert.equal(
    resolveDataDir({ env: { SBOX_DATA_DIR: '/tmp/legacy' }, home: '/home/me', exists: () => false }),
    '/tmp/legacy',
  );
  assert.equal(
    resolveDataDir({
      env: {},
      home: '/home/me',
      exists: (file) => file === '/home/me/.sandbox-harness',
    }),
    '/home/me/.sandbox-harness',
  );
  assert.equal(
    resolveDataDir({ env: {}, home: '/home/me', exists: () => false }),
    '/home/me/.agent-process-segments',
  );
});

test('resolveAuthToken prefers a non-blank APS token, then the legacy alias, then the file', () => {
  const options = {
    env: { APS_AUTH_TOKEN: '  aps-token  ', SBOX_AUTH_TOKEN: 'legacy-token' },
    dataDir: '/tmp/data',
    exists: () => true,
    readFile: () => 'file-token\n',
  };
  assert.deepEqual(resolveAuthToken(options), {
    token: 'aps-token',
    source: 'env',
    path: null,
  });

  assert.deepEqual(resolveAuthToken({ ...options, env: { APS_AUTH_TOKEN: '   ', SBOX_AUTH_TOKEN: 'legacy-token' } }), {
    token: 'legacy-token',
    source: 'env',
    path: null,
  });

  assert.deepEqual(resolveAuthToken({ ...options, env: {} }), {
    token: 'file-token',
    source: 'file',
    path: '/tmp/data/auth-token',
  });
});

test('missing and unreadable token errors never contain a token value', () => {
  assert.throws(
    () => requireAuthToken({ env: {}, dataDir: '/tmp/data', exists: () => false }),
    (error) =>
      error instanceof AuthTokenError &&
      error.message.includes('/tmp/data/auth-token') &&
      error.message.includes('APS_AUTH_TOKEN') &&
      !error.message.includes('secret'),
  );
  assert.throws(
    () =>
      resolveAuthToken({
        env: {},
        dataDir: '/tmp/data',
        exists: () => true,
        readFile: () => {
          const error = new Error('denied');
          error.code = 'EACCES';
          throw error;
        },
      }),
    (error) => error.message.includes('/tmp/data/auth-token') && error.message.includes('EACCES'),
  );
});

test('bearer headers and generated tokens have no URL component', () => {
  assert.deepEqual(bearerHeaders('abc'), { authorization: 'Bearer abc' });
  const token = generateAuthToken();
  assert.match(token, /^[A-Za-z0-9_-]{43}$/);
  assert.equal(token.includes('?'), false);
  assert.equal(token.includes('/'), false);
});

test('parseAuthCookie extracts the host-only session id and attributes', () => {
  assert.deepEqual(
    parseAuthCookie([
      'other=1; Path=/',
      'aps_session="session-id"; Path=/; HttpOnly; SameSite=Strict; Max-Age=60',
    ]),
    {
      name: 'aps_session',
      value: 'session-id',
      secure: false,
      httpOnly: true,
      sameSite: 'strict',
      path: '/',
    },
  );
  assert.equal(parseAuthCookie(['aps_session=; Path=/']), null);
  assert.equal(parseAuthCookie([]), null);
});

test('loginForCookie posts JSON, returns a cookie, and never puts the token in a URL', async () => {
  const calls = [];
  const cookie = await loginForCookie({
    base: 'http://brain.example',
    token: 'operator-token',
    fetchImpl: async (url, init) => {
      calls.push({ url, init });
      return response(204, {
        headers: { 'set-cookie': ['aps_session=session-id; Path=/; HttpOnly; SameSite=Strict'] },
      });
    },
  });
  assert.equal(calls[0].url, 'http://brain.example/api/auth/login');
  assert.equal(calls[0].init.body, JSON.stringify({ token: 'operator-token' }));
  assert.equal(calls[0].url.includes('operator-token'), false);
  assert.deepEqual(cookieHeader(cookie), { cookie: 'aps_session=session-id' });
});

test('loginForCookie explains wrong tokens and throttling without echoing the token', async () => {
  await assert.rejects(
    loginForCookie({
      base: 'http://brain.example',
      token: 'wrong-secret',
      fetchImpl: async () => response(401),
    }),
    (error) => error.message.includes('401') && !error.message.includes('wrong-secret'),
  );
  await assert.rejects(
    loginForCookie({
      base: 'http://brain.example',
      token: 'wrong-secret',
      fetchImpl: async () => response(429, { headers: { 'retry-after': '60' } }),
    }),
    (error) => error.message.includes('429') && error.message.includes('60'),
  );
});

test('loginForCookie fails loudly when the auth route is missing', async () => {
  for (const status of [404, 405]) {
    await assert.rejects(
      loginForCookie({
        base: 'http://brain.example',
        token: 'operator-token',
        fetchImpl: async () => response(status),
      }),
      (error) =>
        error.message.includes(`POST /api/auth/login -> ${status}`) &&
        !error.message.includes('operator-token'),
    );
  }
});

test('loginForCookie keeps the auth-disabled 204 without a cookie as null', async () => {
  assert.equal(
    await loginForCookie({
      base: 'http://brain.example',
      token: 'operator-token',
      fetchImpl: async () => response(204),
    }),
    null,
  );
});

test('authStatus reports signed-out and signed-in and fails on a missing route', async () => {
  assert.deepEqual(
    await authStatus({
      base: 'http://brain.example',
      fetchImpl: async () => response(200, { body: { authenticated: false } }),
    }),
    { authenticated: false },
  );
  assert.deepEqual(
    await authStatus({
      base: 'http://brain.example',
      fetchImpl: async () => response(200, { body: { authenticated: true } }),
    }),
    { authenticated: true },
  );
  for (const status of [404, 405]) {
    await assert.rejects(
      authStatus({ base: 'http://brain.example', fetchImpl: async () => response(status) }),
      (error) => error.message.includes(`GET /api/auth/status -> ${status}`),
    );
  }
});

test('setBrowserCookie injects a host-only cookie without a URL token', async () => {
  const cookies = [];
  await setBrowserCookie(
    { async setCookie(cookie) { cookies.push(cookie); } },
    'http://brain.example',
    { name: 'aps_session', value: 'session-id', httpOnly: true, secure: false, sameSite: 'strict', path: '/' },
  );
  assert.deepEqual(cookies, [
    {
      name: 'aps_session',
      value: 'session-id',
      url: 'http://brain.example',
      path: '/',
      httpOnly: true,
      secure: false,
      sameSite: 'Strict',
    },
  ]);
});

test('loopback detection accepts the local names and rejects everything else', () => {
  for (const host of ['localhost', '127.0.0.1', '::1', '[::1]', '0:0:0:0:0:0:0:1']) {
    assert.equal(isLoopbackHost(host), true, host);
  }
  for (const host of ['brain.example', '127.0.0.1.evil.com', '10.0.0.1', '']) {
    assert.equal(isLoopbackHost(host), false, host);
  }
  assert.equal(isLoopbackBase('http://127.0.0.1:7391'), true);
  assert.equal(isLoopbackBase('https://[::1]:8443'), true);
  assert.equal(isLoopbackBase('https://brain.example'), false);
  assert.equal(isLoopbackBase('not a url'), false);
});

test('the proof-script auth helper keeps no pre-auth fallback', () => {
  const source = readFileSync(path.join(repoRoot, 'scripts', 'e2e', 'auth.mjs'), 'utf8');
  assert.doesNotMatch(source, /allowUnavailable/);
  assert.doesNotMatch(source, /available:\s*false/);
});

test('migrate-paths remains health-only', () => {
  const source = readFileSync(path.join(repoRoot, 'scripts', 'migrate-paths.mjs'), 'utf8');
  assert.doesNotMatch(source, /\/api\//);
});

test('operator scripts keep the token out of argv and URLs', () => {
  const smoke = readFileSync(path.join(repoRoot, 'scripts', 'smoke.sh'), 'utf8');
  assert.match(smoke, /AUTH_HEADER/);
  assert.match(smoke, /-H @"\$AUTH_HEADER"/);
  assert.doesNotMatch(smoke, /Authorization: Bearer \$AUTH_TOKEN/);

  for (const file of ['ui-smoke.mjs', 'screenshots.mjs', 'systemd-sandbox-probe.mjs']) {
    const source = readFileSync(path.join(repoRoot, 'scripts', file), 'utf8');
    assert.match(source, /from '\.\/e2e\/auth\.mjs'/, `${file} uses the shared auth helper`);
    assert.doesNotMatch(source, /\?.*token=/i, `${file} does not put a token in a query`);
    assert.doesNotMatch(source, /localStorage|sessionStorage/, `${file} stores no token`);
  }
});
