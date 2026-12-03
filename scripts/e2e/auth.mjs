// Operator-token helpers shared by the proof and operator scripts.
//
// The server cannot be imported here (it is TypeScript under src/server), so
// this mirrors the client-side rule from src/server/src/auth/client-token.ts:
// non-blank APS_AUTH_TOKEN (or SBOX_AUTH_TOKEN) first, then
// <dataDir>/auth-token. Tokens are never printed, put in URLs, or passed as
// command-line arguments.
import { randomBytes } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const AUTH_TOKEN_ENV_NAMES = Object.freeze(['APS_AUTH_TOKEN', 'SBOX_AUTH_TOKEN']);

export class AuthTokenError extends Error {
  constructor(tokenPath) {
    super(`no operator auth token: set APS_AUTH_TOKEN or create ${tokenPath} with mode 0600`);
    this.name = 'AuthTokenError';
    this.tokenPath = tokenPath;
  }
}

function nonBlank(value) {
  return typeof value === 'string' && value.trim() !== '' ? value.trim() : undefined;
}

export function resolveDataDir({ env = process.env, home = os.homedir(), exists = existsSync } = {}) {
  const explicit = nonBlank(env.APS_DATA_DIR) ?? nonBlank(env.SBOX_DATA_DIR);
  if (explicit !== undefined) return explicit;

  const canonical = path.join(home, '.agent-process-segments');
  if (exists(canonical)) return canonical;
  const legacy = path.join(home, '.sandbox-harness');
  if (exists(legacy)) return legacy;
  return canonical;
}

export function authTokenPath(dataDir) {
  return path.join(dataDir, 'auth-token');
}

export function readAuthTokenFile({
  env = process.env,
  dataDir = resolveDataDir({ env }),
  exists = existsSync,
  readFile = (file) => readFileSync(file, 'utf8'),
} = {}) {
  const file = authTokenPath(dataDir);
  if (!exists(file)) return null;
  let raw;
  try {
    raw = readFile(file);
  } catch (error) {
    const code = error?.code ?? 'unknown';
    throw new Error(`could not read the operator auth token at ${file} (${code})`, {
      cause: error,
    });
  }
  const token = raw.trim();
  return token === '' ? null : { token, source: 'file', path: file };
}

export function resolveAuthToken({
  env = process.env,
  dataDir = resolveDataDir({ env }),
  exists = existsSync,
  readFile,
} = {}) {
  const fromEnv = nonBlank(env.APS_AUTH_TOKEN) ?? nonBlank(env.SBOX_AUTH_TOKEN);
  if (fromEnv !== undefined) return { token: fromEnv, source: 'env', path: null };
  return readAuthTokenFile({ env, dataDir, exists, readFile });
}

export function requireAuthToken(options = {}) {
  const resolved = resolveAuthToken(options);
  if (resolved !== null) return resolved;
  const env = options.env ?? process.env;
  throw new AuthTokenError(authTokenPath(options.dataDir ?? resolveDataDir({ env })));
}

export function generateAuthToken({ randomBytesImpl = randomBytes } = {}) {
  return randomBytesImpl(32).toString('base64url');
}

export function bearerHeaders(token) {
  return { authorization: `Bearer ${token}` };
}

/** True for the loopback names a local brain can legitimately answer on. */
export function isLoopbackHost(hostname) {
  const host = String(hostname ?? '')
    .replace(/^\[|\]$/g, '')
    .toLowerCase();
  return (
    host === 'localhost' ||
    host === '127.0.0.1' ||
    host === '::1' ||
    host === '0:0:0:0:0:0:0:1'
  );
}

/** Parse a base URL and report whether it is loopback; malformed URLs are not. */
export function isLoopbackBase(base) {
  try {
    return isLoopbackHost(new URL(base).hostname);
  } catch {
    return false;
  }
}

export function cookieHeader(cookie) {
  return { cookie: `${cookie.name}=${cookie.value}` };
}

function setCookieHeaders(response) {
  if (typeof response.headers?.getSetCookie === 'function') return response.headers.getSetCookie();
  const raw = response.headers?.get?.('set-cookie');
  return raw ? [raw] : [];
}

export function parseAuthCookie(setCookies) {
  for (const raw of setCookies) {
    const [pair, ...attributes] = String(raw).split(';');
    if (!pair) continue;
    const index = pair.indexOf('=');
    if (index < 0) continue;
    if (pair.slice(0, index).trim() !== 'aps_session') continue;
    let value = pair.slice(index + 1).trim();
    if (value.startsWith('"') && value.endsWith('"')) value = value.slice(1, -1);
    if (value === '') continue;
    const lowered = attributes.map((attribute) => attribute.trim().toLowerCase());
    const sameSite = lowered.find((attribute) => attribute.startsWith('samesite='));
    return {
      name: 'aps_session',
      value,
      secure: lowered.includes('secure'),
      httpOnly: lowered.includes('httponly'),
      sameSite: sameSite ? sameSite.slice('samesite='.length) : 'lax',
      path: '/',
    };
  }
  return null;
}

/**
 * Exchange the operator token for a host-only `aps_session` cookie.
 *
 * Returns null when the brain does not have the auth routes yet (404/405).
 * That is the pre-auth compatible path; a real auth deployment always answers
 * the route, and a wrong token still fails loudly.
 */
export async function loginForCookie({
  base,
  token,
  fetchImpl = fetch,
  allowUnavailable = true,
} = {}) {
  const response = await fetchImpl(`${base}/api/auth/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ token }),
  });
  if (allowUnavailable && (response.status === 404 || response.status === 405)) return null;
  if (response.status === 204) return parseAuthCookie(setCookieHeaders(response));
  if (response.status === 401) {
    throw new Error('the brain rejected the operator token (401); check APS_AUTH_TOKEN or the token file');
  }
  if (response.status === 429) {
    const retry = response.headers?.get?.('retry-after');
    throw new Error(
      `too many login attempts (429)${retry ? `; retry after ${retry} seconds` : ''}`,
    );
  }
  throw new Error(`POST /api/auth/login -> ${response.status}`);
}

/** Read the public status probe. A 404 means this brain has no auth routes yet. */
export async function authStatus({ base, fetchImpl = fetch } = {}) {
  const response = await fetchImpl(`${base}/api/auth/status`);
  if (response.status === 404 || response.status === 405) return { available: false, authenticated: true };
  if (!response.ok) throw new Error(`GET /api/auth/status -> ${response.status}`);
  const body = await response.json();
  return {
    available: true,
    authenticated: body !== null && typeof body === 'object' && body.authenticated === true,
  };
}

/** Inject the host-only session cookie into a Puppeteer page without a URL token. */
export async function setBrowserCookie(page, base, cookie) {
  if (cookie === null) return;
  await page.setCookie({
    name: cookie.name,
    value: cookie.value,
    url: base,
    path: cookie.path ?? '/',
    httpOnly: cookie.httpOnly ?? true,
    secure: cookie.secure === true,
    sameSite: cookie.sameSite === 'none' ? 'None' : cookie.sameSite === 'strict' ? 'Strict' : 'Lax',
  });
}

/** Resolve a token or explain why the script cannot talk to an auth-enabled brain. */
export function tokenForBase(base, { env = process.env, ...options } = {}) {
  const resolved = requireAuthToken({ env, ...options });
  return { ...resolved, headers: bearerHeaders(resolved.token), base };
}
