import type { TerminalSessionInfo } from './types';

/** The daemon's error frame for an id that no longer exists. */
export const MISSING_SESSION_ERROR = 'terminal session not found';

/** The optional size sent when a focused tab attaches or claims the PTY. */
export interface TerminalAttachSize {
  cols: number;
  rows: number;
}

/**
 * A tab is the resize authority only when it is both shown and receiving keyboard
 * focus. Visibility alone is not enough: a tab in an unfocused browser window is
 * still `visible`, and must not claim the shared PTY size from the active window.
 */
export function isFocusedWindow(): boolean {
  return document.visibilityState === 'visible' && document.hasFocus();
}

/**
 * Build the `/ws/terminal` URL for one attachment. The optional size must be
 * omitted entirely when the tab is not the resize authority.
 */
export function terminalWsUrl(sessionId: string, size?: TerminalAttachSize): string {
  const protocol = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
  const query = new URLSearchParams({ sessionId });
  if (size) {
    query.set('cols', String(size.cols));
    query.set('rows', String(size.rows));
  }
  return `${protocol}//${window.location.host}/ws/terminal?${query.toString()}`;
}

/** A decoded frame from the daemon's `/ws/terminal` stream. */
export type TerminalFrame =
  | { t: 'data'; data: string }
  | { t: 'buffer'; data: string }
  | { t: 'ready'; session?: TerminalSessionInfo }
  | { t: 'error'; message?: string }
  | { t: 'exit'; code: number | null }
  | { t: 'closed'; code: number | null }
  | { t: 'unknown' };

function normalizeCode(value: unknown): number | null {
  return typeof value === 'number' ? value : null;
}

/**
 * Parse one raw WebSocket payload into a protocol frame. Malformed or
 * unrecognized frames become `unknown` instead of throwing; callers keep their
 * own fallback copy, recovery policy, and UI effects.
 */
export function decodeTerminalFrame(raw: unknown): TerminalFrame {
  let value: unknown;
  try {
    value = JSON.parse(String(raw));
  } catch {
    return { t: 'unknown' };
  }
  if (typeof value !== 'object' || value === null) return { t: 'unknown' };
  const message = value as Record<string, unknown>;
  switch (message.t) {
    case 'data':
      return typeof message.data === 'string'
        ? { t: 'data', data: message.data }
        : { t: 'unknown' };
    case 'buffer':
      return typeof message.data === 'string'
        ? { t: 'buffer', data: message.data }
        : { t: 'unknown' };
    case 'ready':
      return message.session
        ? { t: 'ready', session: message.session as TerminalSessionInfo }
        : { t: 'ready' };
    case 'error':
      return typeof message.message === 'string'
        ? { t: 'error', message: message.message }
        : { t: 'error' };
    case 'exit':
      return { t: 'exit', code: normalizeCode(message.code) };
    case 'closed':
      return { t: 'closed', code: normalizeCode(message.code) };
    default:
      return { t: 'unknown' };
  }
}

/**
 * The daemon replays its whole bounded buffer, not a delta, so a replayed
 * buffer must clear any output already shown in this terminal. The caller owns
 * the prior-output state so each surface keeps its own lifetime for it.
 */
export function shouldResetBuffer(hasOutput: boolean): boolean {
  return hasOutput;
}
