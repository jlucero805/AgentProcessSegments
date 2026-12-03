/** Auto-reconnect policy for the terminal panel after an unexpected socket close. */

const BASE_DELAY_MS = 1_000;
const MAX_DELAY_MS = 30_000;

/** Close code the server uses when a paste exceeds the terminal input cap. */
export const TERMINAL_INPUT_TOO_LARGE_CODE = 1009;

/** Shown in the terminal instead of retrying the same oversized input. */
export const TERMINAL_INPUT_TOO_LARGE_MESSAGE =
  'paste too large — input was not sent; split it into smaller chunks, then press Reconnect';

/** 1 s, 2 s, 4 s, 8 s, 16 s, then 30 s. */
export function reconnectDelay(attempt: number): number {
  const index = Number.isFinite(attempt) ? Math.max(0, Math.floor(attempt)) : 0;
  return Math.min(MAX_DELAY_MS, BASE_DELAY_MS * 2 ** index);
}

/**
 * 1000 is a normal close (shell exited or the tab was closed); 1008 means the
 * session is gone; 1009 means the last paste was too large for the input cap;
 * 1011 is a terminal error. Everything else — including 1001 during a server
 * restart and 1006/1013 transport failures — is worth retrying. Retrying 1009
 * would only close the next socket again without sending the paste.
 */
export function shouldAutoReconnect(code: number): boolean {
  return (
    code !== 1000 &&
    code !== 1008 &&
    code !== TERMINAL_INPUT_TOO_LARGE_CODE &&
    code !== 1011
  );
}
