import { chmodSync, readFileSync, writeFileSync } from 'node:fs';
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import path from 'node:path';
import { ensurePrivateDir } from '../util/files.js';

/** The design's one operator credential: 32 random bytes, base64url encoded. */
export function generateToken(): string {
  return randomBytes(32).toString('base64url');
}

const TOKEN_PATTERN = /^[\x21-\x7e]{16,512}$/;

/** Lowercase hex SHA-256, used for the token fingerprint and session ids. */
export function sha256Hex(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

/** The fingerprint stored on every session so a rotated token invalidates it. */
export function fingerprintToken(token: string): string {
  return sha256Hex(token);
}

/** Constant-time token comparison over fixed-size SHA-256 digests. */
export function tokensEqual(candidate: string, expected: string): boolean {
  return timingSafeEqual(
    createHash('sha256').update(candidate).digest(),
    createHash('sha256').update(expected).digest(),
  );
}

export interface TokenLoadResult {
  token: string;
  path: string;
  /** True when this process created the token file. */
  created: boolean;
}

export interface TokenLoadOptions {
  /** Non-blank `APS_AUTH_TOKEN`/`SBOX_AUTH_TOKEN`, already resolved by config. */
  envToken?: string | null;
  tokenPath: string;
}

function invalidEnvToken(): Error {
  return new Error(
    'invalid APS_AUTH_TOKEN/SBOX_AUTH_TOKEN: expected 16-512 visible ASCII ' +
      'characters with no whitespace',
  );
}

function invalidFileToken(file: string): Error {
  return new Error(
    `invalid auth token file ${file}: expected 16-512 visible ASCII ` +
      'characters with no whitespace',
  );
}

function isErrno(error: unknown, code: string): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    (error as { code?: unknown }).code === code
  );
}

function readTokenFile(file: string): string {
  // A missing file is expected on first start; the caller creates it. Any other
  // read failure (permissions, a directory, a race) propagates and fails closed.
  const raw = readFileSync(file, 'utf8');
  const token = raw.trim();
  if (!TOKEN_PATTERN.test(token)) throw invalidFileToken(file);
  // Repair an operator-created file so a loose umask cannot expose the token.
  chmodSync(file, 0o600);
  return token;
}

/**
 * Resolve the operator token.
 *
 * Precedence is a non-blank environment token, then an existing file, then a
 * newly generated file. The file is created exclusively (`wx`) so two starts
 * racing on first boot cannot silently rotate each other's token. The token
 * value is never included in an error or printed.
 */
export function loadOrCreateToken(options: TokenLoadOptions): TokenLoadResult {
  const envToken = options.envToken?.trim();
  if (envToken !== undefined && envToken !== '') {
    if (!TOKEN_PATTERN.test(envToken)) throw invalidEnvToken();
    return { token: envToken, path: options.tokenPath, created: false };
  }

  // Read first so an existing token is never replaced. If the path is missing,
  // create it; an EEXIST from a concurrent start falls back to reading.
  try {
    return { token: readTokenFile(options.tokenPath), path: options.tokenPath, created: false };
  } catch (error) {
    if (!isErrno(error, 'ENOENT')) throw error;
  }

  ensurePrivateDir(path.dirname(options.tokenPath));
  const token = generateToken();
  try {
    writeFileSync(options.tokenPath, `${token}\n`, { flag: 'wx', mode: 0o600 });
  } catch (error) {
    if (!isErrno(error, 'EEXIST')) throw error;
    return { token: readTokenFile(options.tokenPath), path: options.tokenPath, created: false };
  }
  // The mode passed to writeFileSync is subject to umask on some platforms.
  chmodSync(options.tokenPath, 0o600);
  return { token, path: options.tokenPath, created: true };
}
