import { createHash, randomBytes } from 'node:crypto';
import type { Db } from '../db.js';

/** Absolute browser-session lifetime: 30 days. */
export const SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000;
/** Do not write `last_used_at` more than once per hour. */
export const SESSION_LAST_USED_REFRESH_MS = 60 * 60 * 1000;

export interface CreatedSession {
  id: string;
  expiresAt: number;
}

interface SessionRow {
  token_fingerprint: string;
  expires_at: number;
  last_used_at: number;
  revoked_at: number | null;
}

/** The raw session id is only ever in the cookie; the database stores its digest. */
export function hashSessionId(id: string): string {
  return createHash('sha256').update(id, 'utf8').digest('hex');
}

/**
 * SQLite-backed operator sessions. Expiry is absolute; `last_used_at` is
 * observability only and is written at most once per hour.
 */
export class AuthSessionStore {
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
      .run(hashSessionId(id), tokenFingerprint, createdAt, expiresAt, createdAt);
    return { id, expiresAt };
  }

  validate(sessionId: string, tokenFingerprint: string): boolean {
    if (sessionId === '') return false;
    const id = hashSessionId(sessionId);
    const row = this.db
      .prepare(
        `SELECT token_fingerprint, expires_at, last_used_at, revoked_at
           FROM auth_sessions WHERE id = ?`,
      )
      .get(id) as SessionRow | undefined;
    if (row === undefined) return false;
    const now = this.now();
    if (row.revoked_at !== null) return false;
    if (row.expires_at <= now) return false;
    if (row.token_fingerprint !== tokenFingerprint) return false;
    if (now - row.last_used_at >= SESSION_LAST_USED_REFRESH_MS) {
      this.db
        .prepare('UPDATE auth_sessions SET last_used_at = ? WHERE id = ?')
        .run(now, id);
    }
    return true;
  }

  revoke(sessionId: string): boolean {
    if (sessionId === '') return false;
    const result = this.db
      .prepare(
        'UPDATE auth_sessions SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL',
      )
      .run(this.now(), hashSessionId(sessionId));
    return result.changes > 0;
  }

  /** Delete expired and revoked rows. Returns the number removed. */
  prune(): number {
    const result = this.db
      .prepare('DELETE FROM auth_sessions WHERE expires_at <= ? OR revoked_at IS NOT NULL')
      .run(this.now());
    return result.changes;
  }
}
