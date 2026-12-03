import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  linkSync,
  mkdirSync,
  readFileSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import path from 'node:path';

/** Minimum visible-ASCII length for an operator token from the environment or a file. */
export const AUTH_TOKEN_MIN_LENGTH = 16;
/** Maximum visible-ASCII length for an operator token. */
export const AUTH_TOKEN_MAX_LENGTH = 512;

const TOKEN_PATTERN = /^[\x21-\x7e]{16,512}$/;

export type OperatorTokenSource = 'env' | 'file';

export interface OperatorToken {
  token: string;
  path: string;
  source: OperatorTokenSource;
  created: boolean;
}

export interface ResolveOperatorTokenOptions {
  /** Value from `APS_AUTH_TOKEN`/`SBOX_AUTH_TOKEN`; blank is treated as unset. */
  envToken?: string | null;
  /** `<dataDir>/auth-token`. */
  tokenPath: string;
}

/** True for a trimmed 16–512 character visible-ASCII token with no whitespace. */
export function isValidOperatorToken(value: string): boolean {
  return TOKEN_PATTERN.test(value);
}

/** Lowercase SHA-256 hex, used for the token fingerprint stored on sessions. */
export function hashToken(token: string): string {
  return digestToken(token).toString('hex');
}

/** Raw SHA-256 digest, used for constant-time token comparison. */
export function digestToken(token: string): Buffer {
  return createHash('sha256').update(token, 'utf8').digest();
}

/** Compare two tokens without leaking length or prefix information through timing. */
export function tokensEqual(candidate: string, expected: string): boolean {
  return timingSafeEqual(digestToken(candidate), digestToken(expected));
}

/** Compare a candidate token against an already-computed SHA-256 digest. */
export function tokenDigestEquals(candidate: string, expected: Buffer): boolean {
  return timingSafeEqual(digestToken(candidate), expected);
}

function invalidTokenMessage(source: string): string {
  return (
    `invalid ${source}: expected ${AUTH_TOKEN_MIN_LENGTH}-${AUTH_TOKEN_MAX_LENGTH} ` +
    'visible ASCII characters with no whitespace'
  );
}

function readExistingToken(file: string): string {
  let raw: string;
  try {
    raw = readFileSync(file, 'utf8');
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    throw new Error(`unable to read auth token file ${file}: ${reason}`);
  }
  const token = raw.trim();
  if (!isValidOperatorToken(token)) {
    throw new Error(
      `auth token file ${file} is invalid: expected ${AUTH_TOKEN_MIN_LENGTH}-` +
        `${AUTH_TOKEN_MAX_LENGTH} visible ASCII characters with no whitespace`,
    );
  }
  // A rotation may be done by hand; repair the mode the same way the DB is hardened.
  chmodSync(file, 0o600);
  return token;
}

/** Create the file only if it does not exist. Returns false when another process won. */
function createTokenFile(file: string, token: string): boolean {
  const dir = path.dirname(file);
  mkdirSync(dir, { recursive: true });
  // Write a complete private file first, then hard-link it into place. The link
  // is the atomic create-if-absent step, so a concurrent start can never observe
  // an empty token file or overwrite a winner.
  const temp = path.join(
    dir,
    `.${path.basename(file)}.${process.pid}.${randomBytes(8).toString('hex')}.tmp`,
  );
  try {
    writeFileSync(temp, `${token}\n`, { mode: 0o600, flag: 'wx' });
    try {
      linkSync(temp, file);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'EEXIST') return false;
      throw error;
    }
    chmodSync(file, 0o600);
    return true;
  } finally {
    try {
      unlinkSync(temp);
    } catch {
      // The link path already owns the token; a missing temp is fine.
    }
  }
}

/**
 * Resolve the one operator token. Environment wins over the file; an existing
 * file is never replaced. A missing file is created with mode 0600.
 */
export function resolveOperatorToken(options: ResolveOperatorTokenOptions): OperatorToken {
  const env = options.envToken?.trim() ?? '';
  if (env !== '') {
    if (!isValidOperatorToken(env)) {
      throw new Error(invalidTokenMessage('APS_AUTH_TOKEN/SBOX_AUTH_TOKEN'));
    }
    return { token: env, path: options.tokenPath, source: 'env', created: false };
  }

  if (existsSync(options.tokenPath)) {
    return {
      token: readExistingToken(options.tokenPath),
      path: options.tokenPath,
      source: 'file',
      created: false,
    };
  }

  const token = randomBytes(32).toString('base64url');
  if (!createTokenFile(options.tokenPath, token)) {
    return {
      token: readExistingToken(options.tokenPath),
      path: options.tokenPath,
      source: 'file',
      created: false,
    };
  }
  return { token, path: options.tokenPath, source: 'file', created: true };
}
