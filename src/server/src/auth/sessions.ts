import { randomBytes } from 'node:crypto';
import type { Db } from '../db.js';
import { sha256Hex } from './token.js';

/** Absolute session lifetime; there is no sliding refresh. */
export const SESSION_TTL_MS = 2_592_000_000;
/** `last_used_at` is written at most once per hour to avoid a write per request. */
export const LAST_USED_INTERVAL_MS = 3_600_000;

interface SessionRow {
  token_fingerprint: string;
  expires_at: number;
  last_used_at: number;
  revoked_at: number | null;
}

export interface CreatedSession {
  /** Raw id; only the hash is stored. */
  id: string;
  expiresAt: number;
}

/** SQLite-backed browser sessions. Raw ids never reach the database. */
export class SessionStore {
  constructor(
    private readonly db: Db,
    private readonly now: () => number = Date.now,
  ) {}

  create(tokenFingerprint: string): CreatedSession {
    const id = randomBytes(32).toString('base64url');
    const createdAt = this.now();
    const expiresAt = createdAt + SESSION_TTL_MS;
    this.db
      .prepare(
        `INSERT INTO auth_sessions
           (id, token_fingerprint, created_at, expires_at, last_used_at, revoked_at)
         VALUES (?, ?, ?, ?, ?, NULL)`,
      )
      .run(sha256Hex(id), tokenFingerprint, createdAt, expiresAt, createdAt);
    return { id, expiresAt };
  }

  /** Validate a raw id against the current token fingerprint. */
  validate(rawId: string, tokenFingerprint: string): boolean {
    if (rawId === '') return false;
    const now = this.now();
    const row = this.db
      .prepare(
        `SELECT token_fingerprint, expires_at, last_used_at, revoked_at
           FROM auth_sessions WHERE id = ?`,
      )
      .get(sha256Hex(rawId)) as SessionRow | undefined;
    if (row === undefined) return false;
    if (row.revoked_at !== null) return false;
    if (row.expires_at <= now) return false;
    if (row.token_fingerprint !== tokenFingerprint) return false;
    if (now - row.last_used_at >= LAST_USED_INTERVAL_MS) {
      this.db
        .prepare('UPDATE auth_sessions SET last_used_at = ? WHERE id = ?')
        .run(now, sha256Hex(rawId));
    }
    return true;
  }

  revoke(rawId: string): void {
    if (rawId === '') return;
    this.db
      .prepare('UPDATE auth_sessions SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL')
      .run(this.now(), sha256Hex(rawId));
  }

  prune(): number {
    return this.db
      .prepare('DELETE FROM auth_sessions WHERE expires_at <= ? OR revoked_at IS NOT NULL')
      .run(this.now()).changes;
  }
}
