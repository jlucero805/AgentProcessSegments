/**
 * Exact `Host` parsing and matching for the app-wide allowlist.
 *
 * This module is pure. `config.ts` owns the environment names, the derived
 * default set, and the startup error, so the matcher stays independently
 * testable and the same parser can serve the Origin check.
 */

export interface ParsedHost {
  /** Lowercase hostname without brackets or a trailing dot. */
  hostname: string;
  /** Decimal port without leading zeros, or '' when there was no port. */
  port: string;
}

const HOSTNAME = /^[a-z0-9._-]+$/;
const PORT = /^\d{1,5}$/;

function stripTrailingDot(value: string): string {
  return value.endsWith('.') ? value.slice(0, -1) : value;
}

/** Validate a non-IPv6 hostname and normalize case and one trailing dot. */
function normalizeHostname(value: string): string | null {
  const hostname = stripTrailingDot(value.trim().toLowerCase());
  if (hostname === '' || hostname.includes('..')) return null;
  if (hostname.startsWith('.') || hostname.endsWith('.')) return null;
  if (!HOSTNAME.test(hostname)) return null;
  return hostname;
}

/** Compress an IPv6 literal to the canonical `URL` form, without brackets. */
function normalizeIpv6(value: string): string | null {
  if (value === '' || value.includes('%')) return null;
  try {
    const hostname = new URL(`http://[${value}]/`).hostname;
    if (!hostname.startsWith('[') || !hostname.endsWith(']')) return null;
    return hostname.slice(1, -1);
  } catch {
    return null;
  }
}

/** Normalize a decimal port, rejecting zero, overflow, and non-digits. */
function normalizePort(value: string): string | null {
  if (!PORT.test(value)) return null;
  const port = Number(value);
  if (port < 1 || port > 65535) return null;
  return String(port);
}

function parseBracketed(value: string): ParsedHost | null {
  const end = value.indexOf(']');
  if (end === -1) return null;
  const hostname = normalizeIpv6(value.slice(1, end));
  if (hostname === null) return null;
  const rest = value.slice(end + 1);
  if (rest === '') return { hostname, port: '' };
  if (!rest.startsWith(':')) return null;
  const port = normalizePort(rest.slice(1));
  return port === null ? null : { hostname, port };
}

/**
 * Parse a raw `Host` header or one allowlist entry. Returns `null` for
 * anything ambiguous or malformed; callers deny rather than guess.
 *
 * A bare IPv6 literal has no port. IPv6 with a port must be bracketed.
 */
export function parseHostHeader(value: string | undefined): ParsedHost | null {
  if (value === undefined) return null;
  const trimmed = value.trim();
  if (trimmed === '' || trimmed.includes(',')) return null;
  if (/\s/.test(trimmed)) return null;
  if (trimmed.startsWith('[')) return parseBracketed(trimmed);

  const colons = (trimmed.match(/:/g) ?? []).length;
  if (colons >= 2) {
    const hostname = normalizeIpv6(trimmed);
    return hostname === null ? null : { hostname, port: '' };
  }
  if (colons === 1) {
    const colon = trimmed.indexOf(':');
    const hostname = normalizeHostname(trimmed.slice(0, colon));
    const port = normalizePort(trimmed.slice(colon + 1));
    if (hostname === null || port === null) return null;
    return { hostname, port };
  }
  const hostname = normalizeHostname(trimmed);
  return hostname === null ? null : { hostname, port: '' };
}

/**
 * Canonicalize one allowlist entry. The returned string is what
 * `Config.allowedHosts` stores and what callers compare against.
 */
export function normalizeHostEntry(value: string): string | null {
  const parsed = parseHostHeader(value);
  if (parsed === null) return null;
  if (parsed.port === '') return parsed.hostname;
  return parsed.hostname.includes(':')
    ? `[${parsed.hostname}]:${parsed.port}`
    : `${parsed.hostname}:${parsed.port}`;
}

/**
 * True when the raw `Host` is exactly allowlisted. A bare entry matches any
 * request port; a `host:port` entry matches only that port. There is no DNS
 * lookup, suffix match, or subdomain wildcard.
 */
export function isAllowedHost(
  value: string | undefined,
  allowedHosts: readonly string[],
): boolean {
  const target = parseHostHeader(value);
  if (target === null) return false;
  for (const entry of allowedHosts) {
    const normalized = normalizeHostEntry(entry);
    if (normalized === null) continue;
    const allowed = parseHostHeader(normalized);
    if (allowed === null || allowed.hostname !== target.hostname) continue;
    if (allowed.port === '' || allowed.port === target.port) return true;
  }
  return false;
}
