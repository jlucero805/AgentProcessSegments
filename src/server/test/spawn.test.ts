import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { expectProcessGone, PROCESS_GONE_TIMEOUT_MS } from './process-gone.js';
import { runProcess } from './run-process.js';
import { tmpDir } from './tmp.js';

// The PID-file wait is a startup condition, not a reap, so it keeps its own bound;
// the abort case below then spends the reap budget on top of it.
const SPAWN_SETUP_TIMEOUT_MS = 10_000;

/**
 * The pid bash wrote before `exec`, or 0 while the redirect has truncated the file
 * but the command has not written yet. `existsSync` alone is not enough: the empty
 * file parses to 0, and `process.kill(0, 0)` probes this process's own group, so the
 * liveness wait would burn its whole budget instead of failing.
 */
function readPid(pidFile: string): number {
  if (!existsSync(pidFile)) return 0;
  const text = readFileSync(pidFile, 'utf8').trim();
  return /^[1-9]\d*$/.test(text) ? Number(text) : 0;
}

describe('runProcess', () => {
  it('captures standard output, standard error, and the exit status', async () => {
    const result = await runProcess(process.execPath, [
      '-e',
      "process.stdout.write('out'); process.stderr.write('err'); process.exit(3);",
    ]);

    expect(result).toEqual({
      status: 3,
      signal: null,
      stdout: 'out',
      stderr: 'err',
      aborted: false,
    });
  }, 30_000);

  it('kills the child process group when the signal aborts', async () => {
    const dir = tmpDir('run-process');
    const pidFile = path.join(dir, 'pid');
    const controller = new AbortController();
    const pending = runProcess('bash', ['-c', 'echo $$ > "$PIDFILE"; exec sleep 30'], {
      env: { ...process.env, PIDFILE: pidFile },
      signal: controller.signal,
    });

    await vi.waitFor(() => expect(readPid(pidFile)).toBeGreaterThan(0), {
      timeout: SPAWN_SETUP_TIMEOUT_MS,
    });
    const pid = readPid(pidFile);

    controller.abort();
    const result = await pending;

    expect(result.aborted).toBe(true);
    expect(result.status).toBeNull();
    await expectProcessGone(pid);
  }, SPAWN_SETUP_TIMEOUT_MS + PROCESS_GONE_TIMEOUT_MS + 10_000);
});
