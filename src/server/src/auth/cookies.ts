/** Host-only browser session cookie. The value is an opaque session id. */
export const SESSION_COOKIE_NAME = 'aps_session';
/** 30 days, matching the absolute server-side session lifetime. */
export const SESSION_COOKIE_MAX_AGE_SECONDS = 30 * 24 * 60 * 60;

export interface SessionCookieOptions {
  /** Add `Secure` only when the effective request scheme is https. */
  secure: boolean;
}

/**
 * Read one cookie by exact name. The first occurrence wins, surrounding
 * whitespace is ignored, one matching pair of double quotes is stripped, and
 * malformed entries are skipped.
 */
export function parseCookie(header: string | undefined, name: string): string | undefined {
  if (header === undefined || name === '') return undefined;
  for (const part of header.split(';')) {
    const equals = part.indexOf('=');
    if (equals === -1) continue;
    if (part.slice(0, equals).trim() !== name) continue;
    let value = part.slice(equals + 1).trim();
    if (value.length >= 2 && value.startsWith('"') && value.endsWith('"')) {
      value = value.slice(1, -1);
    }
    return value === '' ? undefined : value;
  }
  return undefined;
}

function attributes(options: SessionCookieOptions): string {
  return `Path=/; HttpOnly; SameSite=Strict${options.secure ? '; Secure' : ''}`;
}

export function serializeSessionCookie(
  sessionId: string,
  options: SessionCookieOptions,
): string {
  return (
    `${SESSION_COOKIE_NAME}=${sessionId}; ` +
    `Max-Age=${SESSION_COOKIE_MAX_AGE_SECONDS}; ${attributes(options)}`
  );
}

export function clearSessionCookie(options: SessionCookieOptions): string {
  return (
    `${SESSION_COOKIE_NAME}=; Max-Age=0; Expires=Thu, 01 Jan 1970 00:00:00 GMT; ` +
    attributes(options)
  );
}
