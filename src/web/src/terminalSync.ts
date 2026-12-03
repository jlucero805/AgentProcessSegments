import type { TerminalSessionInfo } from './types';

/** How often an open panel reconciles its strip with the server. */
export const TERMINAL_SYNC_INTERVAL_MS = 5_000;

/**
 * The strip renders ids, cwd, and the live dot, so those fields plus the creation
 * time are what a reconciliation needs to compare. `attached` is deliberately
 * ignored: another tab attaching to the same PTY must not re-render the strip.
 */
export function sameTerminalSessions(
  previous: readonly TerminalSessionInfo[],
  next: readonly TerminalSessionInfo[],
): boolean {
  if (previous.length !== next.length) return false;
  for (let index = 0; index < previous.length; index += 1) {
    const before = previous[index];
    const after = next[index];
    if (!before || !after) return false;
    if (
      before.id !== after.id ||
      before.alive !== after.alive ||
      before.cwd !== after.cwd ||
      before.createdAt !== after.createdAt
    ) {
      return false;
    }
  }
  return true;
}
