import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { expectProcessGone, PROCESS_GONE_TIMEOUT_MS } from './process-gone.js';
import { runProcess } from './run-process.js';
import { tmpDir } from './tmp.js';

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

    await vi.waitFor(() => expect(existsSync(pidFile)).toBe(true), {
      timeout: PROCESS_GONE_TIMEOUT_MS,
    });
    const pid = Number(readFileSync(pidFile, 'utf8'));

    controller.abort();
    const result = await pending;

    expect(result.aborted).toBe(true);
    expect(result.status).toBeNull();
    await expectProcessGone(pid);
  }, 30_000);
});
