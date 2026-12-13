import { spawn, type ChildProcess } from 'node:child_process';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it, vi } from 'vitest';
import { walkFiles } from '../src/util/files.js';
import { expectProcessGone, PROCESS_GONE_TIMEOUT_MS } from './process-gone.js';

const repo = path.resolve(fileURLToPath(new URL('../../../', import.meta.url)));
const testDir = path.join(repo, 'src', 'server', 'test');

/** Spawn a Node one-liner and fail loudly when the process could not start. */
function spawnNode(source: string): ChildProcess {
  const child = spawn(process.execPath, ['-e', source], { stdio: 'ignore' });
  if (child.pid === undefined) throw new Error(`could not spawn node: ${source}`);
  return child;
}

function pidOf(child: ChildProcess): number {
  if (child.pid === undefined) throw new Error('spawned child has no pid');
  return child.pid;
}

describe('expectProcessGone', () => {
  it('keeps load headroom above the vi.waitFor default', () => {
    expect(PROCESS_GONE_TIMEOUT_MS).toBeGreaterThanOrEqual(20_000);
  });

  it.each([0, -1, 1.5, Number.NaN])(
    'rejects the meaningless pid %s without polling',
    async (pid) => {
      await expect(expectProcessGone(pid, { timeoutMs: 250 })).rejects.toThrow(
        new RegExp(`positive integer pid, received ${pid}`),
      );
    },
  );

  it('resolves once the process is gone', async () => {
    const child = spawnNode('process.exit(0)');
    try {
      await expectProcessGone(pidOf(child));
    } finally {
      child.kill('SIGKILL');
    }
  }, PROCESS_GONE_TIMEOUT_MS + 5_000);

  it('rejects when the process outlives the requested bound', async () => {
    const child = spawnNode('setInterval(() => {}, 1000)');
    const pid = pidOf(child);
    try {
      await expect(expectProcessGone(pid, { timeoutMs: 250 })).rejects.toThrow(
        new RegExp(`process ${pid} was not gone within 250ms`),
      );
    } finally {
      child.kill('SIGKILL');
    }
  }, 15_000);

  it('rejects EPERM instead of treating a live process as gone', async () => {
    const child = spawnNode('setInterval(() => {}, 1000)');
    const pid = pidOf(child);
    const denied = Object.assign(new Error('operation not permitted'), { code: 'EPERM' });
    const kill = vi.spyOn(process, 'kill').mockImplementation(() => {
      throw denied;
    });
    try {
      await expect(expectProcessGone(pid, { timeoutMs: 250 })).rejects.toThrow(
        new RegExp(`process ${pid} was not gone within 250ms.*EPERM`),
      );
    } finally {
      kill.mockRestore();
      child.kill('SIGKILL');
    }
  }, 15_000);
});

describe('process-gone source guard', () => {
  const inlinePoll = /\bprocess\.kill\s*\(\s*[^,()]+,\s*0\s*\)/;
  const localDefinition =
    /\b(?:function|const|let|var)\s+(?:expectProcessGone|PROCESS_GONE_TIMEOUT_MS)\b/;

  it('keeps every PID liveness poll behind the shared helper', () => {
    const offenders: string[] = [];

    for (const file of walkFiles(testDir)) {
      if (!file.endsWith('.ts')) continue;
      if (file === 'process-gone.ts' || file === 'process-gone.test.ts') continue;
      const source = readFileSync(path.join(testDir, file), 'utf8')
        .replace(/\/\*[\s\S]*?\*\//g, '')
        .replace(/^\s*\/\/.*$/gm, '');
      if (inlinePoll.test(source)) {
        offenders.push(`${file} polls process.kill(pid, 0) inline; use expectProcessGone()`);
      }
      if (localDefinition.test(source)) {
        offenders.push(
          `${file} defines expectProcessGone/PROCESS_GONE_TIMEOUT_MS locally; ` +
            'import them from ./process-gone.js',
        );
      }
    }

    expect(
      offenders,
      'import expectProcessGone() from test/process-gone.ts; ' +
        'do not inline PID liveness polls or local copies',
    ).toEqual([]);
  });
});
