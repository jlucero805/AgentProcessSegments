/** Auto-reconnect policy for the terminal panel after an unexpected socket close. */

export const MAX_RECONNECT_ATTEMPTS = 5;

const BASE_DELAY_MS = 500;
const MAX_DELAY_MS = 8_000;

/** 500 ms, 1 s, 2 s, 4 s, 8 s, then capped. */
export function reconnectDelay(attempt: number): number {
  const index = Number.isFinite(attempt) ? Math.max(0, Math.floor(attempt)) : 0;
  return Math.min(MAX_DELAY_MS, BASE_DELAY_MS * 2 ** index);
}

/**
 * 1000 is a normal close (shell exited or the tab was closed); 1008 means the
 * session is gone. Everything else — including 1001 during a server restart and
 * 1006/1013 transport failures — is worth retrying.
 */
export function shouldAutoReconnect(code: number): boolean {
  return code !== 1000 && code !== 1008;
}
