import { spawn, type ChildProcess } from 'node:child_process';

/** The subset of `spawnSync` results the integration tests assert on. */
export interface ProcessResult {
  status: number | null;
  signal: NodeJS.Signals | null;
  stdout: string;
  stderr: string;
  aborted: boolean;
}

export interface ProcessOptions {
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  signal?: AbortSignal;
}

/**
 * Run a one-shot process without blocking the event loop.
 *
 * The child gets its own process group on POSIX so that aborting the test (Vitest
 * aborts its per-test signal on timeout) kills the whole tree, not just the direct
 * child. Resolve after an abort instead of rejecting: the test has already timed
 * out and is no longer awaited, so a late rejection would be unhandled.
 */
export function runProcess(
  command: string,
  args: readonly string[],
  options: ProcessOptions = {},
): Promise<ProcessResult> {
  const { cwd, env, signal } = options;
  if (signal?.aborted === true) {
    return Promise.resolve({
      status: null,
      signal: null,
      stdout: '',
      stderr: '',
      aborted: true,
    });
  }

  return new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      cwd,
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
      detached: process.platform !== 'win32',
    });
    let stdout = '';
    let stderr = '';
    let aborted = false;

    const cleanup = (): void => {
      signal?.removeEventListener('abort', onAbort);
    };
    const onAbort = (): void => {
      aborted = true;
      killProcessGroup(child);
    };

    signal?.addEventListener('abort', onAbort, { once: true });
    if (signal?.aborted === true) onAbort();

    child.stdout?.setEncoding('utf8');
    child.stderr?.setEncoding('utf8');
    child.stdout?.on('data', (chunk: string) => {
      stdout += chunk;
    });
    child.stderr?.on('data', (chunk: string) => {
      stderr += chunk;
    });
    child.on('error', (error) => {
      cleanup();
      reject(error);
    });
    child.on('close', (status, childSignal) => {
      cleanup();
      resolve({ status, signal: childSignal, stdout, stderr, aborted });
    });
  });
}

function killProcessGroup(child: ChildProcess): void {
  if (child.pid === undefined) return;
  try {
    process.kill(-child.pid, 'SIGKILL');
  } catch {
    try {
      child.kill('SIGKILL');
    } catch {
      // Already gone.
    }
  }
}
