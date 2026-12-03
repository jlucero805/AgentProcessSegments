/** The host-only browser session cookie. */
export const SESSION_COOKIE_NAME = 'aps_session';

/** Absolute session lifetime; the design fixes it at 30 days. */
export const SESSION_MAX_AGE_SECONDS = 2_592_000;

/**
 * Read the raw session id from a `Cookie` header.
 *
 * The value is opaque: it is never URL-decoded or interpreted. The first
 * occurrence wins, matching browser behavior, and a malformed header simply
 * yields no session.
 */
export function parseSessionCookie(header: string | undefined): string | null {
  if (header === undefined || header === '') return null;
  for (const entry of header.split(';')) {
    const equals = entry.indexOf('=');
    if (equals === -1) continue;
    if (entry.slice(0, equals).trim() !== SESSION_COOKIE_NAME) continue;
    let value = entry.slice(equals + 1).trim();
    if (value.length >= 2 && value.startsWith('"') && value.endsWith('"')) {
      value = value.slice(1, -1);
    }
    return value === '' ? null : value;
  }
  return null;
}

/** Serialize the session cookie; `Secure` follows the effective request scheme. */
export function serializeSessionCookie(id: string, secure: boolean): string {
  const parts = [
    `${SESSION_COOKIE_NAME}=${id}`,
    `Max-Age=${SESSION_MAX_AGE_SECONDS}`,
    'Path=/',
    'HttpOnly',
    'SameSite=Strict',
  ];
  if (secure) parts.push('Secure');
  return parts.join('; ');
}

/** Serialize the cookie that removes a session. */
export function serializeClearedSessionCookie(secure: boolean): string {
  const parts = [
    `${SESSION_COOKIE_NAME}=`,
    'Max-Age=0',
    'Expires=Thu, 01 Jan 1970 00:00:00 GMT',
    'Path=/',
    'HttpOnly',
    'SameSite=Strict',
  ];
  if (secure) parts.push('Secure');
  return parts.join('; ');
}
