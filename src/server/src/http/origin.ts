import { isLoopbackHost } from '../config.js';
import { parseHostHeader } from './host.js';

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
  const target = parseHostHeader(host);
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
