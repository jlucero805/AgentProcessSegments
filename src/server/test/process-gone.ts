import { vi } from 'vitest';

// libuv and node-pty reap a killed child asynchronously, so a liveness probe can keep
// succeeding after the process is dead. Twenty seconds leaves room for a loaded host
// while still fitting inside the spawning tests' explicit timeouts; callers derive
// those timeouts from this constant.
export const PROCESS_GONE_TIMEOUT_MS = 20_000;

/** True only for ESRCH, the error that proves the PID no longer exists. */
function isEsrch(error: unknown): boolean {
  return (error as NodeJS.ErrnoException | undefined)?.code === 'ESRCH';
}

function describeError(error: unknown): string {
  return (error as NodeJS.ErrnoException | undefined)?.code ?? String(error);
}

/** Wait until `pid` no longer exists, with load headroom for the asynchronous reap. */
export async function expectProcessGone(
  pid: number,
  { timeoutMs = PROCESS_GONE_TIMEOUT_MS }: { timeoutMs?: number } = {},
): Promise<void> {
  if (!Number.isInteger(pid) || pid <= 0) {
    throw new TypeError(
      `expectProcessGone requires a positive integer pid, received ${String(pid)}`,
    );
  }

  let last = 'process.kill(pid, 0) still succeeds';
  try {
    await vi.waitFor(
      () => {
        try {
          process.kill(pid, 0);
        } catch (error) {
          if (isEsrch(error)) return;
          last = `process.kill(pid, 0) threw ${describeError(error)}`;
          throw error;
        }
        last = 'process.kill(pid, 0) still succeeds';
        throw new Error(last);
      },
      { timeout: timeoutMs },
    );
  } catch (error) {
    throw new Error(`process ${pid} was not gone within ${timeoutMs}ms (${last})`, {
      cause: error,
    });
  }
}
