import { expect, vi } from 'vitest';

// node-pty/libuv reap the child asynchronously after a kill; a zombie keeps
// process.kill(pid, 0) succeeding until waitpid completes.
export const PROCESS_GONE_TIMEOUT_MS = 10_000;

/** Wait until `pid` no longer exists, with load headroom for the asynchronous reap. */
export async function expectProcessGone(
  pid: number,
  { timeoutMs = PROCESS_GONE_TIMEOUT_MS }: { timeoutMs?: number } = {},
): Promise<void> {
  await vi.waitFor(() => expect(() => process.kill(pid, 0)).toThrow(), {
    timeout: timeoutMs,
  });
}
