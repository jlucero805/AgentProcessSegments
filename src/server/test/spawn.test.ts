import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { expectProcessGone, PROCESS_GONE_TIMEOUT_MS } from './process-gone.js';
import { runProcess } from './run-process.js';
import { tmpDir } from './tmp.js';

const PID_FILE_TIMEOUT_MS = 5_000;

/** Read a PID only once the child has written a complete positive integer. */
function readPidFile(file: string): number | undefined {
  try {
    const raw = readFileSync(file, 'utf8').trim();
    if (raw === '') return undefined;
    const pid = Number(raw);
    return Number.isInteger(pid) && pid > 0 ? pid : undefined;
  } catch {
    return undefined;
  }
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
    const pending = runProcess(
      'bash',
      [
        '-c',
        'printf "%s\\n" "$$" > "$PIDFILE.tmp" && mv "$PIDFILE.tmp" "$PIDFILE"; exec sleep 30',
      ],
      {
        env: { ...process.env, PIDFILE: pidFile },
        signal: controller.signal,
      },
    );

    const pid = await vi.waitFor(
      () => {
        const found = readPidFile(pidFile);
        if (found === undefined) throw new Error(`pid file ${pidFile} is not populated`);
        return found;
      },
      { timeout: PID_FILE_TIMEOUT_MS },
    );
    expect(pid).toBeGreaterThan(0);

    controller.abort();
    const result = await pending;

    expect(result.aborted).toBe(true);
    expect(result.status).toBeNull();
    await expectProcessGone(pid);
  }, PROCESS_GONE_TIMEOUT_MS + 10_000);
});
