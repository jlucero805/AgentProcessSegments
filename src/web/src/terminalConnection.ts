/** Auto-reconnect policy for the terminal panel after an unexpected socket close. */

const BASE_DELAY_MS = 1_000;
const MAX_DELAY_MS = 30_000;

/** 1 s, 2 s, 4 s, 8 s, 16 s, then 30 s. */
export function reconnectDelay(attempt: number): number {
  const index = Number.isFinite(attempt) ? Math.max(0, Math.floor(attempt)) : 0;
  return Math.min(MAX_DELAY_MS, BASE_DELAY_MS * 2 ** index);
}

/**
 * 1000 is a normal close (shell exited or the tab was closed); 1008 means the
 * session is gone; 1011 is a terminal error. The panel re-ensures once for a
 * 1008 that arrives before its first attach; this policy still covers every
 * later close. Everything else — including 1001 during a server restart and
 * 1006/1013 transport failures — is worth retrying.
 */
export function shouldAutoReconnect(code: number): boolean {
  return code !== 1000 && code !== 1008 && code !== 1011;
}
