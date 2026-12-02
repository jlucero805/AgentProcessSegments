import { isLoopbackHost } from '../config.js';

export interface OriginCheck {
  /** The request's `Origin` header, when present. */
  origin: string | undefined;
  /** The request's `Host` header, when present. */
  host: string | undefined;
  /** Canonical origins from `APS_ALLOWED_ORIGINS`. */
  allowedOrigins: readonly string[];
}

interface ParsedOrigin {
  origin: string;
  hostname: string;
  port: string;
  /** True when the URL did not spell out a port, so it uses 80 or 443. */
  defaultPort: boolean;
}

interface ParsedHost {
  hostname: string;
  port: string;
}

function normalizeHostname(hostname: string): string {
  return hostname.trim().toLowerCase().replace(/^\[|\]$/g, '');
}

function parseOrigin(value: string): ParsedOrigin | null {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return null;
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
  if (url.hostname === '' || url.username !== '' || url.password !== '') return null;
  // The Origin header carries only scheme, host, and port.
  if (url.pathname !== '/' || url.search !== '' || url.hash !== '') return null;
  const defaultPort = url.port === '';
  return {
    origin: url.origin,
    hostname: normalizeHostname(url.hostname),
    port: defaultPort ? (url.protocol === 'https:' ? '443' : '80') : url.port,
    defaultPort,
  };
}

/** Split a `Host` value without resolving it. Bare IPv6 literals have no port. */
function parseHost(value: string): ParsedHost | null {
  const trimmed = value.trim();
  if (trimmed === '') return null;
  if (trimmed.startsWith('[')) {
    const end = trimmed.indexOf(']');
    if (end === -1) return null;
    const hostname = normalizeHostname(trimmed.slice(0, end + 1));
    const rest = trimmed.slice(end + 1);
    if (rest === '') return { hostname, port: '' };
    if (!rest.startsWith(':')) return null;
    const port = rest.slice(1);
    return /^\d+$/.test(port) ? { hostname, port } : null;
  }
  const colon = trimmed.lastIndexOf(':');
  if (colon === -1) return { hostname: normalizeHostname(trimmed), port: '' };
  // A bare IPv6 Host has more than one colon and cannot carry a port here.
  if (trimmed.indexOf(':') !== colon) {
    return { hostname: normalizeHostname(trimmed), port: '' };
  }
  const port = trimmed.slice(colon + 1);
  if (!/^\d+$/.test(port)) return null;
  return { hostname: normalizeHostname(trimmed.slice(0, colon)), port };
}

/**
 * Decide whether a browser-originated request may reach the brain. A missing
 * `Origin` is a non-browser client; browsers always send it on a cross-origin
 * request and on every WebSocket upgrade. The SPA, API, and socket share one
 * origin, so a matching Host, a configured allowlist entry, or a loopback dev
 * pair is the whole allowlist. Malformed input is denied, never thrown.
 */
export function isAllowedOrigin({
  origin,
  host,
  allowedOrigins,
}: OriginCheck): boolean {
  if (origin === undefined || origin.trim() === '') return true;
  const parsed = parseOrigin(origin);
  if (parsed === null) return false;
  if (allowedOrigins.includes(parsed.origin)) return true;
  if (host === undefined) return false;
  const target = parseHost(host);
  if (target === null) return false;
  if (parsed.hostname === target.hostname) {
    // A Host without a port can only match an origin that uses its default port.
    const portMatches =
      target.port === '' ? parsed.defaultPort : parsed.port === target.port;
    if (portMatches) return true;
  }
  // The Vite dev server rewrites Host to the brain port but keeps its own
  // loopback Origin. A public page is never loopback, so this is still narrow.
  return isLoopbackHost(parsed.hostname) && isLoopbackHost(target.hostname);
}
