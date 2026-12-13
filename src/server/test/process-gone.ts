import { vi } from 'vitest';

// node-pty/libuv reap the child asynchronously after a kill, and a starved worker
// can delay that reap for seconds. This is load headroom, not expected reap
// latency, so every caller's per-test timeout must clear this budget plus its own
// setup.
export const PROCESS_GONE_TIMEOUT_MS = 20_000;

interface Probe {
  readonly state: 'gone' | 'alive' | 'error';
  readonly detail: string;
}

/** One liveness probe. Only `ESRCH` proves the pid was reaped. */
function probe(pid: number): Probe {
  try {
    process.kill(pid, 0);
    return { state: 'alive', detail: `process.kill(${pid}, 0) succeeded` };
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ESRCH') return { state: 'gone', detail: 'ESRCH' };
    return {
      state: 'error',
      detail: `process.kill(${pid}, 0) failed with ${code ?? 'no errno code'}`,
    };
  }
}

/**
 * Wait until `pid` no longer exists, with load headroom for the asynchronous reap.
 *
 * Only `ESRCH` counts as gone: `EPERM` means the process still exists, so it rejects
 * instead of passing. A timeout names the pid, the budget, and the last probe so a
 * future flake is attributable without extra logging.
 */
export async function expectProcessGone(
  pid: number,
  { timeoutMs = PROCESS_GONE_TIMEOUT_MS }: { timeoutMs?: number } = {},
): Promise<void> {
  // `process.kill(0, 0)` probes the caller's own process group and `kill(-1, 0)`
  // probes every permitted process, so a bogus pid would look alive forever.
  if (!Number.isInteger(pid) || pid <= 0) {
    throw new Error(`cannot check process ${pid}: a PID must be a positive integer`);
  }

  let last = probe(pid);
  if (last.state === 'gone') return;
  if (last.state === 'error') {
    throw new Error(`cannot check process ${pid}: ${last.detail}`);
  }

  try {
    await vi.waitFor(
      () => {
        last = probe(pid);
        if (last.state !== 'gone') throw new Error(last.detail);
      },
      { timeout: timeoutMs },
    );
  } catch (cause) {
    throw new Error(
      `process ${pid} was not gone within ${timeoutMs} ms; last probe: ${last.detail}`,
      { cause },
    );
  }
}
