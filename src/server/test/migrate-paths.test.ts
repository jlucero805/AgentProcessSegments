import { spawn, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { createServer } from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { tmpDir } from './tmp.js';
import Database from 'better-sqlite3';
import { describe, expect, it } from 'vitest';
import { legacyPathWarning, loadConfig } from '../src/config.js';
import { runProcess, type ProcessResult } from './run-process.js';

const script = fileURLToPath(new URL('../../../scripts/migrate-paths.mjs', import.meta.url));
const HOLDER_READY_TIMEOUT_MS = 5000;

interface RunOptions {
  active?: string[];
  systemctl?: boolean;
  brainPort?: string;
  dataDir?: string;
  legacyDataDir?: string;
  /** Vitest's per-test cancellation signal; forwarded to the child, not the env. */
  signal: AbortSignal;
}

function workspace() {
  const root = tmpDir('migrate');
  const home = path.join(root, 'home');
  const cwd = path.join(root, 'repo');
  const configHome = path.join(root, 'config');
  const stateHome = path.join(root, 'state');
  const bin = path.join(root, 'bin');
  const emptyBin = path.join(root, 'empty-bin');
  mkdirSync(home, { recursive: true });
  mkdirSync(cwd, { recursive: true });
  mkdirSync(bin, { recursive: true });
  mkdirSync(emptyBin, { recursive: true });
  writeSystemctl(bin);
  return { root, home, cwd, configHome, stateHome, bin, emptyBin };
}

function writeSystemctl(bin: string): void {
  const file = path.join(bin, 'systemctl');
  writeFileSync(
    file,
    [
      '#!/bin/sh',
      'scope=system',
      'if [ "$1" = "--user" ]; then scope=user; shift; fi',
      'for last; do :; done',
      'for entry in $SYSTEMCTL_ACTIVE; do',
      '  if [ "$entry" = "$scope:$last" ]; then exit 0; fi',
      'done',
      'exit 3',
      '',
    ].join('\n'),
  );
  chmodSync(file, 0o755);
}

function runEnv(
  paths: ReturnType<typeof workspace>,
  options: RunOptions,
): NodeJS.ProcessEnv {
  return {
    PATH: options.systemctl === false ? paths.emptyBin : paths.bin,
    HOME: paths.home,
    XDG_CONFIG_HOME: paths.configHome,
    XDG_STATE_HOME: paths.stateHome,
    SYSTEMCTL_ACTIVE: (options.active ?? []).join(' '),
    // A closed port keeps the existing cases hermetic: a developer's brain on the
    // default 7391 must not change their outcome, and a refused probe is silent.
    APS_PORT: options.brainPort ?? '1',
    ...(options.dataDir !== undefined ? { APS_DATA_DIR: options.dataDir } : {}),
    ...(options.legacyDataDir !== undefined ? { SBOX_DATA_DIR: options.legacyDataDir } : {}),
  };
}

function run(
  paths: ReturnType<typeof workspace>,
  args: string[] = [],
  options: RunOptions,
): Promise<ProcessResult> {
  return runProcess(process.execPath, [script, '--home', paths.home, '--cwd', paths.cwd, ...args], {
    cwd: paths.root,
    env: runEnv(paths, options),
    signal: options.signal,
  });
}

interface BrainServer {
  url: string;
  port: number;
  requests: string[];
  close: () => Promise<void>;
}

/** A stand-in for the brain's GET /health, reachable on loopback. */
async function startBrain(
  options: { status?: number; body?: unknown } = {},
): Promise<BrainServer> {
  const requests: string[] = [];
  const server = createServer((request, response) => {
    requests.push(request.url ?? '');
    response.writeHead(options.status ?? 200, { 'content-type': 'application/json' });
    response.end(JSON.stringify(options.body ?? { ok: true }));
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const address = server.address();
  if (!address || typeof address === 'string') {
    server.close();
    throw new Error('brain test server has no port');
  }
  return {
    url: `http://127.0.0.1:${address.port}`,
    port: address.port,
    requests,
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.closeAllConnections();
        server.close((error) => (error ? reject(error) : resolve()));
      }),
  };
}

async function waitForHolder(child: ChildProcess): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    // Fail fast if the placeholder process never signals readiness.
    // eslint-disable-next-line no-restricted-syntax -- bounded fail-fast guard, not a synchronization wait
    const timer = setTimeout(() => {
      reject(new Error('holder process did not become ready'));
    }, HOLDER_READY_TIMEOUT_MS);
    timer.unref();
    const onData = (chunk: Buffer | string) => {
      if (!String(chunk).includes('ready')) return;
      clearTimeout(timer);
      child.stdout?.off('data', onData);
      resolve();
    };
    child.stdout?.on('data', onData);
    child.once('error', (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.once('exit', (code) => {
      clearTimeout(timer);
      reject(new Error(`holder process exited early with code ${code}`));
    });
  });
}

async function stopHolder(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return;
  const exited = once(child, 'exit');
  child.kill('SIGKILL');
  await exited;
}

/** Hold a file descriptor open in a separate process until the test stops it. */
async function holdFile(file: string): Promise<ChildProcess> {
  const code = [
    "const fs = require('node:fs');",
    `fs.openSync(${JSON.stringify(file)}, 'r');`,
    "process.stdout.write('ready');",
    'setInterval(() => {}, 1000);',
  ].join(' ');
  const child = spawn(process.execPath, ['-e', code], {
    stdio: ['ignore', 'pipe', 'inherit'],
  });
  try {
    await waitForHolder(child);
  } catch (error) {
    child.kill('SIGKILL');
    throw error;
  }
  return child;
}

/** Start a separate process with a cwd inside the migration source. */
async function holdCwd(cwd: string): Promise<ChildProcess> {
  const child = spawn(
    process.execPath,
    ['-e', "process.stdout.write('ready'); setInterval(() => {}, 1000);"],
    { cwd, stdio: ['ignore', 'pipe', 'inherit'] },
  );
  try {
    await waitForHolder(child);
  } catch (error) {
    child.kill('SIGKILL');
    throw error;
  }
  return child;
}

function write(file: string, body = 'x'): void {
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, body);
}

/** Write a heartbeat file; `ageMs` backdates its mtime so no test sleeps. */
function writeBrainLock(
  dir: string,
  body: Record<string, unknown> | string = {},
  ageMs = 0,
): string {
  mkdirSync(dir, { recursive: true });
  const file = path.join(dir, 'brain.lock');
  const text =
    typeof body === 'string'
      ? body
      : JSON.stringify({
          version: 1,
          pid: 4321,
          host: 'brain-host',
          port: 7391,
          startedAt: new Date().toISOString(),
          heartbeatAt: new Date().toISOString(),
          ...body,
        });
  writeFileSync(file, text);
  if (ageMs > 0) {
    const seconds = (Date.now() - ageMs) / 1000;
    utimesSync(file, seconds, seconds);
  }
  return file;
}

function seedLegacy(paths: ReturnType<typeof workspace>) {
  const data = path.join(paths.home, '.sandbox-harness');
  const config = path.join(paths.configHome, 'sandbox-harness');
  const state = path.join(paths.stateHome, 'sandbox-harness');
  write(path.join(data, 'requests', 'req-1', 'session.json'), '{"sessionId":"s1"}');
  write(path.join(config, 'config.json'), '{"master":{}}');
  write(path.join(config, 'process.json'), '{"version":1}');
  write(path.join(state, 'errors.log'), '{"source":"old"}\n');
  const db = path.join(paths.cwd, 'sandbox-harness.sqlite');
  write(db, 'db');
  write(`${db}-wal`, 'wal');
  write(`${db}-shm`, 'shm');
  return { data, config, state, db };
}

describe('migrate-paths script', () => {
  it('reports planned moves without changing anything in dry-run mode', async ({ signal }) => {
    const paths = workspace();
    const legacy = seedLegacy(paths);

    const result = await run(paths, ['--dry-run'], { signal });

    expect(result.status).toBe(0);
    expect(result.stdout).toContain('would move data directory');
    expect(result.stdout).toContain('would move config directory');
    expect(result.stdout).toContain('would move state directory');
    expect(result.stdout).toContain('would move database');
    expect(result.stdout).toContain('would move database-wal');
    expect(result.stdout).toContain('would move database-shm');
    expect(result.stdout).toContain('dry run: no files were changed');
    expect(existsSync(legacy.data)).toBe(true);
    expect(existsSync(path.join(paths.home, '.agent-process-segments'))).toBe(false);
  }, 30_000);

  it('moves every default location, including SQLite sidecars', async ({ signal }) => {
    const paths = workspace();
    const legacy = seedLegacy(paths);

    const result = await run(paths, [], { signal });

    expect(result.status).toBe(0);
    expect(result.stdout).toContain('migration complete');
    expect(existsSync(legacy.data)).toBe(false);
    expect(existsSync(legacy.config)).toBe(false);
    expect(existsSync(legacy.state)).toBe(false);
    expect(existsSync(legacy.db)).toBe(false);
    expect(
      readFileSync(
        path.join(paths.home, '.agent-process-segments', 'requests', 'req-1', 'session.json'),
        'utf8',
      ),
    ).toContain('s1');
    expect(
      readFileSync(path.join(paths.configHome, 'agent-process-segments', 'config.json'), 'utf8'),
    ).toContain('master');
    expect(
      readFileSync(path.join(paths.stateHome, 'agent-process-segments', 'errors.log'), 'utf8'),
    ).toContain('old');
    expect(readFileSync(path.join(paths.cwd, 'agent-process-segments.sqlite'), 'utf8')).toBe('db');
    expect(readFileSync(path.join(paths.cwd, 'agent-process-segments.sqlite-wal'), 'utf8')).toBe(
      'wal',
    );
    expect(readFileSync(path.join(paths.cwd, 'agent-process-segments.sqlite-shm'), 'utf8')).toBe(
      'shm',
    );
  }, 30_000);

  it('never overwrites an existing destination', async ({ signal }) => {
    const paths = workspace();
    const legacy = seedLegacy(paths);
    write(path.join(paths.home, '.agent-process-segments', 'keep.txt'), 'new');

    const result = await run(paths, [], { signal });

    expect(result.status).toBe(0);
    expect(result.stderr).toContain('skip data directory');
    expect(existsSync(path.join(legacy.data, 'requests', 'req-1', 'session.json'))).toBe(true);
    expect(
      readFileSync(path.join(paths.home, '.agent-process-segments', 'keep.txt'), 'utf8'),
    ).toBe('new');
  }, 30_000);

  it('is a no-op on a second run', async ({ signal }) => {
    const paths = workspace();
    seedLegacy(paths);
    expect((await run(paths, [], { signal })).status).toBe(0);

    const result = await run(paths, [], { signal });

    expect(result.status).toBe(0);
    expect(result.stdout).toContain('nothing to migrate');
  }, 30_000);

  it('refuses to move while the renamed brain unit is active', async ({ signal }) => {
    const paths = workspace();
    const legacy = seedLegacy(paths);

    const result = await run(paths, [], { active: ['user:agent-process-segments.service'], signal });

    expect(result.status).toBe(1);
    expect(result.stderr).toContain('agent-process-segments.service');
    expect(result.stderr).toContain('--allow-running');
    expect(result.stderr).toContain('systemctl --user stop agent-process-segments.service');
    expect(existsSync(legacy.data)).toBe(true);
    expect(existsSync(legacy.config)).toBe(true);
    expect(existsSync(legacy.state)).toBe(true);
    expect(existsSync(legacy.db)).toBe(true);
    expect(existsSync(`${legacy.db}-wal`)).toBe(true);
    expect(existsSync(`${legacy.db}-shm`)).toBe(true);
    expect(existsSync(path.join(paths.home, '.agent-process-segments'))).toBe(false);
    expect(existsSync(path.join(paths.cwd, 'agent-process-segments.sqlite'))).toBe(false);
  }, 30_000);

  it('refuses to move while the legacy system unit is active', async ({ signal }) => {
    const paths = workspace();
    seedLegacy(paths);

    const result = await run(paths, [], { active: ['system:sandbox-harness.service'], signal });

    expect(result.status).toBe(1);
    expect(result.stderr).toContain('sandbox-harness.service (system)');
    expect(result.stderr).toContain('sudo systemctl stop sandbox-harness.service');
  }, 30_000);

  it('names both units when both are active', async ({ signal }) => {
    const paths = workspace();
    seedLegacy(paths);

    const result = await run(paths, [], {
      active: ['user:agent-process-segments.service', 'user:sandbox-harness.service'],
      signal,
    });

    expect(result.status).toBe(1);
    expect(result.stderr).toContain('agent-process-segments.service (user)');
    expect(result.stderr).toContain('sandbox-harness.service (user)');
  }, 30_000);

  it('warns but still previews in dry-run mode while a unit is active', async ({ signal }) => {
    const paths = workspace();
    const legacy = seedLegacy(paths);

    const result = await run(paths, ['--dry-run'], {
      active: ['user:agent-process-segments.service'],
      signal,
    });

    expect(result.status).toBe(0);
    expect(result.stderr).toContain('a real run would refuse');
    expect(result.stdout).toContain('would move data directory');
    expect(result.stdout).toContain('dry run: no files were changed');
    expect(existsSync(legacy.data)).toBe(true);
    expect(existsSync(path.join(paths.home, '.agent-process-segments'))).toBe(false);
  }, 30_000);

  it('warns and previews with --allow-running in dry-run mode', async ({ signal }) => {
    const paths = workspace();
    const legacy = seedLegacy(paths);

    const result = await run(paths, ['--dry-run', '--allow-running'], {
      active: ['user:agent-process-segments.service'],
      signal,
    });

    expect(result.status).toBe(0);
    expect(result.stderr).toContain('would move files under a live brain');
    expect(result.stdout).toContain('would move data directory');
    expect(result.stdout).toContain('dry run: no files were changed');
    expect(existsSync(legacy.data)).toBe(true);
  }, 30_000);

  it('moves with --allow-running and warns about corruption', async ({ signal }) => {
    const paths = workspace();
    const legacy = seedLegacy(paths);

    const result = await run(paths, ['--allow-running'], {
      active: ['user:agent-process-segments.service'],
      signal,
    });

    expect(result.status).toBe(0);
    expect(result.stderr).toContain('can corrupt the database');
    expect(result.stdout).toContain('migration complete');
    expect(existsSync(legacy.data)).toBe(false);
    expect(existsSync(path.join(paths.home, '.agent-process-segments'))).toBe(true);
    expect(readFileSync(path.join(paths.cwd, 'agent-process-segments.sqlite-wal'), 'utf8')).toBe(
      'wal',
    );
    expect(readFileSync(path.join(paths.cwd, 'agent-process-segments.sqlite-shm'), 'utf8')).toBe(
      'shm',
    );
  }, 30_000);

  it.skipIf(process.platform !== 'linux')(
    'refuses while a process holds the legacy database open',
    async ({ signal }) => {
      const paths = workspace();
      const legacy = seedLegacy(paths);
      const holder = await holdFile(legacy.db);

      try {
        const result = await run(paths, [], { signal });

        expect(result.status).toBe(1);
        expect(result.stderr).toMatch(/pid \d+ \(.+\)/);
        expect(result.stderr).toContain('sandbox-harness.sqlite open');
        expect(result.stderr).toContain('--allow-running');
        expect(existsSync(legacy.data)).toBe(true);
        expect(existsSync(legacy.config)).toBe(true);
        expect(existsSync(legacy.state)).toBe(true);
        expect(existsSync(legacy.db)).toBe(true);
        expect(existsSync(`${legacy.db}-wal`)).toBe(true);
        expect(existsSync(`${legacy.db}-shm`)).toBe(true);
        expect(existsSync(path.join(paths.home, '.agent-process-segments'))).toBe(false);
        expect(existsSync(path.join(paths.cwd, 'agent-process-segments.sqlite'))).toBe(false);
      } finally {
        await stopHolder(holder);
      }
    },
    30_000,
  );

  it.skipIf(process.platform !== 'linux')(
    'refuses while a process cwd is inside the legacy data directory',
    async ({ signal }) => {
      const paths = workspace();
      const legacy = seedLegacy(paths);
      const holder = await holdCwd(legacy.data);

      try {
        const result = await run(paths, [], { signal });

        expect(result.status).toBe(1);
        expect(result.stderr).toMatch(/pid \d+ \(.+\)/);
        expect(result.stderr).toContain('has cwd');
        expect(result.stderr).toContain('.sandbox-harness');
        expect(existsSync(legacy.data)).toBe(true);
        expect(existsSync(path.join(paths.home, '.agent-process-segments'))).toBe(false);
      } finally {
        await stopHolder(holder);
      }
    },
    30_000,
  );

  it.skipIf(process.platform !== 'linux')(
    'refuses while a process holds a file inside the legacy config directory open',
    async ({ signal }) => {
      const paths = workspace();
      const legacy = seedLegacy(paths);
      const holder = await holdFile(path.join(legacy.config, 'config.json'));

      try {
        const result = await run(paths, [], { signal });

        expect(result.status).toBe(1);
        expect(result.stderr).toMatch(/pid \d+ \(.+\)/);
        expect(result.stderr).toContain('config.json open');
        expect(existsSync(legacy.config)).toBe(true);
        expect(existsSync(path.join(paths.configHome, 'agent-process-segments'))).toBe(false);
      } finally {
        await stopHolder(holder);
      }
    },
    30_000,
  );

  it.skipIf(process.platform !== 'linux')(
    'warns but previews in dry-run mode while a process holds a path',
    async ({ signal }) => {
      const paths = workspace();
      const legacy = seedLegacy(paths);
      const holder = await holdFile(legacy.db);

      try {
        const result = await run(paths, ['--dry-run'], { signal });

        expect(result.status).toBe(0);
        expect(result.stderr).toContain('a real run would refuse');
        expect(result.stderr).toContain('using the planned paths');
        expect(result.stdout).toContain('would move data directory');
        expect(result.stdout).toContain('dry run: no files were changed');
        expect(existsSync(legacy.db)).toBe(true);
        expect(existsSync(path.join(paths.cwd, 'agent-process-segments.sqlite'))).toBe(false);
      } finally {
        await stopHolder(holder);
      }
    },
    30_000,
  );

  it.skipIf(process.platform !== 'linux')(
    'moves with --allow-running and warns while a process holds a path',
    async ({ signal }) => {
      const paths = workspace();
      const legacy = seedLegacy(paths);
      const holder = await holdFile(legacy.db);

      try {
        const result = await run(paths, ['--allow-running'], { signal });

        expect(result.status).toBe(0);
        expect(result.stderr).toContain('can corrupt the database');
        expect(result.stdout).toContain('migration complete');
        expect(existsSync(legacy.db)).toBe(false);
        expect(readFileSync(path.join(paths.cwd, 'agent-process-segments.sqlite'), 'utf8')).toBe(
          'db',
        );
        expect(
          readFileSync(path.join(paths.cwd, 'agent-process-segments.sqlite-wal'), 'utf8'),
        ).toBe('wal');
        expect(
          readFileSync(path.join(paths.cwd, 'agent-process-segments.sqlite-shm'), 'utf8'),
        ).toBe('shm');
      } finally {
        await stopHolder(holder);
      }
    },
    30_000,
  );

  describe('brain health probe', () => {
    it('refuses to move while a brain answers its health endpoint', async ({ signal }) => {
      const paths = workspace();
      const legacy = seedLegacy(paths);
      const brain = await startBrain();

      try {
        const result = await run(paths, ['--brain-url', brain.url], { signal });

        expect(result.status).toBe(1);
        expect(result.stderr).toContain(`${brain.url}/health`);
        expect(result.stderr).toContain('refusing to migrate');
        expect(result.stderr).toContain('--allow-running');
        expect(brain.requests).toEqual(['/health']);
        expect(existsSync(legacy.data)).toBe(true);
        expect(existsSync(legacy.config)).toBe(true);
        expect(existsSync(legacy.state)).toBe(true);
        expect(existsSync(legacy.db)).toBe(true);
        expect(existsSync(`${legacy.db}-wal`)).toBe(true);
        expect(existsSync(`${legacy.db}-shm`)).toBe(true);
        expect(existsSync(path.join(paths.home, '.agent-process-segments'))).toBe(false);
        expect(existsSync(path.join(paths.cwd, 'agent-process-segments.sqlite'))).toBe(false);
      } finally {
        await brain.close();
      }
    }, 30_000);

    it('probes the APS_PORT port when --brain-url is absent', async ({ signal }) => {
      const paths = workspace();
      const legacy = seedLegacy(paths);
      const brain = await startBrain();

      try {
        const result = await run(paths, [], { brainPort: String(brain.port), signal });

        expect(result.status).toBe(1);
        expect(result.stderr).toContain(`http://127.0.0.1:${brain.port}/health`);
        expect(result.stderr).toContain('--allow-running');
        expect(brain.requests).toEqual(['/health']);
        expect(existsSync(legacy.data)).toBe(true);
        expect(existsSync(path.join(paths.home, '.agent-process-segments'))).toBe(false);
      } finally {
        await brain.close();
      }
    }, 30_000);

    it('continues with a note when the health endpoint is not an APS brain', async ({ signal }) => {
      const paths = workspace();
      const legacy = seedLegacy(paths);
      const brain = await startBrain({ body: { ok: false } });

      try {
        const result = await run(paths, ['--brain-url', brain.url], { signal });

        expect(result.status).toBe(0);
        expect(result.stderr).toContain('is not an APS health endpoint');
        expect(result.stderr).not.toContain('refusing to migrate');
        expect(result.stdout).toContain('migration complete');
        expect(existsSync(legacy.data)).toBe(false);
        expect(existsSync(path.join(paths.home, '.agent-process-segments'))).toBe(true);
      } finally {
        await brain.close();
      }
    }, 30_000);

    it('warns but previews in dry-run mode while a brain answers', async ({ signal }) => {
      const paths = workspace();
      const legacy = seedLegacy(paths);
      const brain = await startBrain();

      try {
        const result = await run(paths, ['--dry-run', '--brain-url', brain.url], { signal });

        expect(result.status).toBe(0);
        expect(result.stderr).toContain('a real run would refuse');
        expect(result.stderr).toContain(`${brain.url}/health`);
        expect(result.stdout).toContain('would move data directory');
        expect(result.stdout).toContain('dry run: no files were changed');
        expect(existsSync(legacy.data)).toBe(true);
        expect(existsSync(path.join(paths.home, '.agent-process-segments'))).toBe(false);
      } finally {
        await brain.close();
      }
    }, 30_000);

    it('warns and moves with --allow-running while a brain answers', async ({ signal }) => {
      const paths = workspace();
      const legacy = seedLegacy(paths);
      const brain = await startBrain();

      try {
        const result = await run(paths, ['--allow-running', '--brain-url', brain.url], { signal });

        expect(result.status).toBe(0);
        expect(result.stderr).toContain('can corrupt the database');
        expect(result.stdout).toContain('migration complete');
        expect(existsSync(legacy.db)).toBe(false);
        expect(readFileSync(path.join(paths.cwd, 'agent-process-segments.sqlite'), 'utf8')).toBe(
          'db',
        );
        expect(
          readFileSync(path.join(paths.cwd, 'agent-process-segments.sqlite-wal'), 'utf8'),
        ).toBe('wal');
        expect(
          readFileSync(path.join(paths.cwd, 'agent-process-segments.sqlite-shm'), 'utf8'),
        ).toBe('shm');
      } finally {
        await brain.close();
      }
    }, 30_000);

    it('does not probe when there is nothing to migrate', async ({ signal }) => {
      const paths = workspace();
      const brain = await startBrain();

      try {
        const result = await run(paths, ['--brain-url', brain.url], { signal });

        expect(result.status).toBe(0);
        expect(result.stdout).toContain('nothing to migrate');
        expect(brain.requests).toEqual([]);
      } finally {
        await brain.close();
      }
    }, 30_000);

    it('reports the active unit and the answering brain together', async ({ signal }) => {
      const paths = workspace();
      seedLegacy(paths);
      const brain = await startBrain();

      try {
        const result = await run(paths, ['--brain-url', brain.url], {
          active: ['user:agent-process-segments.service'],
          signal,
        });

        expect(result.status).toBe(1);
        expect(result.stderr).toContain('agent-process-segments.service (user)');
        expect(result.stderr).toContain(`${brain.url}/health`);
        expect(result.stderr).toContain('--allow-running');
      } finally {
        await brain.close();
      }
    }, 30_000);

    it('continues with a note when an explicit brain URL is unreachable', async ({ signal }) => {
      const paths = workspace();
      const legacy = seedLegacy(paths);

      const result = await run(paths, ['--brain-url', 'http://127.0.0.1:1'], { signal });

      expect(result.status).toBe(0);
      expect(result.stderr).toContain('could not reach the brain at http://127.0.0.1:1/health');
      expect(result.stdout).toContain('migration complete');
      expect(existsSync(legacy.data)).toBe(false);
    }, 30_000);

    it('rejects a non-http --brain-url before planning', async ({ signal }) => {
      const paths = workspace();
      const legacy = seedLegacy(paths);

      const result = await run(paths, ['--brain-url', 'ftp://example'], { signal });

      expect(result.status).toBe(1);
      expect(result.stderr).toContain('--brain-url needs an http(s) URL');
      expect(result.stderr).toContain('Usage:');
      expect(existsSync(legacy.data)).toBe(true);
      expect(existsSync(path.join(paths.home, '.agent-process-segments'))).toBe(false);
    }, 30_000);

    it('continues with a note when APS_PORT is not a usable port', async ({ signal }) => {
      const paths = workspace();
      const legacy = seedLegacy(paths);

      const result = await run(paths, [], { brainPort: 'not-a-port', signal });

      expect(result.status).toBe(0);
      expect(result.stderr).toContain('cannot derive the brain port');
      expect(result.stderr).toContain('--brain-url');
      expect(result.stdout).toContain('migration complete');
      expect(existsSync(legacy.data)).toBe(false);
    }, 30_000);
  });

  describe('brain lock guard', () => {
    it('refuses to move while an opt-in brain lock is fresh', async ({ signal }) => {
      const paths = workspace();
      const legacy = seedLegacy(paths);
      const lock = writeBrainLock(legacy.data);

      const result = await run(paths, [], { signal });

      expect(result.status).toBe(1);
      expect(result.stderr).toContain(`a brain lock is fresh at ${lock}`);
      expect(result.stderr).toContain('pid 4321 on brain-host');
      expect(result.stderr).toContain('--allow-running');
      expect(existsSync(legacy.data)).toBe(true);
      expect(existsSync(legacy.db)).toBe(true);
      expect(existsSync(path.join(paths.home, '.agent-process-segments'))).toBe(false);
    }, 30_000);

    it('checks an explicit --brain-lock outside the migration tree', async ({ signal }) => {
      const paths = workspace();
      const legacy = seedLegacy(paths);
      const lock = writeBrainLock(path.join(paths.root, 'elsewhere'));

      const result = await run(paths, ['--brain-lock', lock], { signal });

      expect(result.status).toBe(1);
      expect(result.stderr).toContain(`a brain lock is fresh at ${lock}`);
      expect(existsSync(legacy.data)).toBe(true);
    }, 30_000);

    it('ignores a stale lock and completes the move', async ({ signal }) => {
      const paths = workspace();
      const legacy = seedLegacy(paths);
      writeBrainLock(legacy.data, {}, 120_000);

      const result = await run(paths, [], { signal });

      expect(result.status).toBe(0);
      expect(result.stderr).toContain('ignoring stale brain lock');
      expect(result.stdout).toContain('migration complete');
      expect(existsSync(legacy.data)).toBe(false);
      expect(existsSync(path.join(paths.home, '.agent-process-segments'))).toBe(true);
    }, 30_000);

    it('still blocks a fresh lock with unparseable content', async ({ signal }) => {
      const paths = workspace();
      const legacy = seedLegacy(paths);
      const lock = writeBrainLock(legacy.data, 'not json');

      const result = await run(paths, [], { signal });

      expect(result.status).toBe(1);
      expect(result.stderr).toContain(`a brain lock is fresh at ${lock}`);
      expect(result.stderr).toContain('not a recognized heartbeat');
      expect(existsSync(legacy.data)).toBe(true);
    }, 30_000);

    it('warns but previews in dry-run mode while a lock is fresh', async ({ signal }) => {
      const paths = workspace();
      const legacy = seedLegacy(paths);
      const lock = writeBrainLock(legacy.data);

      const result = await run(paths, ['--dry-run'], { signal });

      expect(result.status).toBe(0);
      expect(result.stderr).toContain(`a brain lock is fresh at ${lock}`);
      expect(result.stderr).toContain('a real run would refuse');
      expect(result.stdout).toContain('would move data directory');
      expect(result.stdout).toContain('dry run: no files were changed');
      expect(existsSync(legacy.data)).toBe(true);
      expect(existsSync(path.join(paths.home, '.agent-process-segments'))).toBe(false);
    }, 30_000);

    it('warns and moves with --allow-running while a lock is fresh', async ({ signal }) => {
      const paths = workspace();
      const legacy = seedLegacy(paths);
      const lock = writeBrainLock(legacy.data);

      const result = await run(paths, ['--allow-running'], { signal });

      expect(result.status).toBe(0);
      expect(result.stderr).toContain(`a brain lock is fresh at ${lock}`);
      expect(result.stderr).toContain('can corrupt the database');
      expect(result.stdout).toContain('migration complete');
      expect(existsSync(legacy.data)).toBe(false);
      expect(existsSync(path.join(paths.home, '.agent-process-segments'))).toBe(true);
      expect(readFileSync(path.join(paths.cwd, 'agent-process-segments.sqlite'), 'utf8')).toBe(
        'db',
      );
      expect(
        readFileSync(path.join(paths.cwd, 'agent-process-segments.sqlite-wal'), 'utf8'),
      ).toBe('wal');
      expect(
        readFileSync(path.join(paths.cwd, 'agent-process-segments.sqlite-shm'), 'utf8'),
      ).toBe('shm');
    }, 30_000);

    it('reports an active unit and a fresh lock together', async ({ signal }) => {
      const paths = workspace();
      const legacy = seedLegacy(paths);
      const lock = writeBrainLock(legacy.data);

      const result = await run(paths, [], { active: ['user:agent-process-segments.service'], signal });

      expect(result.status).toBe(1);
      expect(result.stderr).toContain('agent-process-segments.service (user) active');
      expect(result.stderr).toContain(`a brain lock is fresh at ${lock}`);
      expect(existsSync(legacy.data)).toBe(true);
    }, 30_000);

    it('continues with a note when an explicit lock file is missing', async ({ signal }) => {
      const paths = workspace();
      const legacy = seedLegacy(paths);
      const missing = path.join(paths.root, 'missing', 'brain.lock');

      const result = await run(paths, ['--brain-lock', missing], { signal });

      expect(result.status).toBe(0);
      expect(result.stderr).toContain(`no brain lock at ${missing}`);
      expect(result.stdout).toContain('migration complete');
      expect(existsSync(legacy.data)).toBe(false);
    }, 30_000);

    it('does not read a lock when there is nothing to migrate', async ({ signal }) => {
      const paths = workspace();
      const lock = writeBrainLock(path.join(paths.root, 'explicit'));

      const result = await run(paths, ['--brain-lock', lock], { signal });

      expect(result.status).toBe(0);
      expect(result.stdout).toContain('nothing to migrate');
      expect(result.stderr).not.toContain('brain lock');
    }, 30_000);

    it('finds a fresh lock in the canonical data dir while only the legacy DB is planned', async ({ signal }) => {
      const paths = workspace();
      write(path.join(paths.cwd, 'sandbox-harness.sqlite'), 'db');
      const lock = writeBrainLock(path.join(paths.home, '.agent-process-segments'));

      const result = await run(paths, [], { signal });

      expect(result.status).toBe(1);
      expect(result.stderr).toContain(`a brain lock is fresh at ${lock}`);
      expect(existsSync(path.join(paths.cwd, 'sandbox-harness.sqlite'))).toBe(true);
      expect(existsSync(path.join(paths.cwd, 'agent-process-segments.sqlite'))).toBe(false);
    }, 30_000);

    it('finds a fresh lock in the active APS_DATA_DIR', async ({ signal }) => {
      const paths = workspace();
      const legacy = seedLegacy(paths);
      const active = path.join(paths.root, 'active-data');
      const lock = writeBrainLock(active);

      const result = await run(paths, [], { dataDir: active, signal });

      expect(result.status).toBe(1);
      expect(result.stderr).toContain(`a brain lock is fresh at ${lock}`);
      expect(existsSync(legacy.data)).toBe(true);
    }, 30_000);

    it('falls back to SBOX_DATA_DIR when APS_DATA_DIR is blank', async ({ signal }) => {
      const paths = workspace();
      const legacy = seedLegacy(paths);
      const active = path.join(paths.root, 'active-data');
      const lock = writeBrainLock(active);

      const result = await run(paths, [], { dataDir: '', legacyDataDir: active, signal });

      expect(result.status).toBe(1);
      expect(result.stderr).toContain(`a brain lock is fresh at ${lock}`);
      expect(existsSync(legacy.data)).toBe(true);
    }, 30_000);

    it('rejects --brain-lock without a value before planning', async ({ signal }) => {
      const paths = workspace();
      const legacy = seedLegacy(paths);

      const result = await run(paths, ['--brain-lock'], { signal });

      expect(result.status).toBe(1);
      expect(result.stderr).toContain('--brain-lock needs a file');
      expect(result.stderr).toContain('Usage:');
      expect(existsSync(legacy.data)).toBe(true);
    }, 30_000);
  });

  it.skipIf(process.platform !== 'linux')(
    'reports nothing to migrate when a process holds a path but every move is skipped',
    async ({ signal }) => {
      const paths = workspace();
      const legacy = seedLegacy(paths);
      write(path.join(paths.home, '.agent-process-segments', 'keep.txt'), 'new');
      write(path.join(paths.configHome, 'agent-process-segments', 'keep.txt'), 'new');
      write(path.join(paths.stateHome, 'agent-process-segments', 'keep.txt'), 'new');
      write(path.join(paths.cwd, 'agent-process-segments.sqlite'), 'new');
      const holder = await holdFile(legacy.db);

      try {
        const result = await run(paths, [], { signal });

        expect(result.status).toBe(0);
        expect(result.stdout).toContain('nothing to migrate');
        expect(result.stderr).not.toContain('refusing to migrate');
      } finally {
        await stopHolder(holder);
      }
    },
    30_000,
  );

  it('still reports nothing to migrate when a unit is active but there is no legacy data', async ({ signal }) => {
    const paths = workspace();

    const result = await run(paths, [], { active: ['user:agent-process-segments.service'], signal });

    expect(result.status).toBe(0);
    expect(result.stdout).toContain('nothing to migrate');
    expect(result.stderr).not.toContain('refusing to migrate');
  }, 30_000);

  it('proceeds with a note when systemctl is unavailable', async ({ signal }) => {
    const paths = workspace();
    const legacy = seedLegacy(paths);

    const result = await run(paths, [], { systemctl: false, signal });

    expect(result.status).toBe(0);
    expect(result.stderr).toContain('could not query systemd');
    expect(result.stdout).toContain('migration complete');
    expect(existsSync(legacy.data)).toBe(false);
  }, 30_000);

  it('documents --allow-running in --help', async ({ signal }) => {
    const paths = workspace();

    const result = await run(paths, ['--help'], { signal });

    expect(result.status).toBe(0);
    expect(result.stdout).toContain('--allow-running');
    expect(result.stdout).toContain('--brain-url');
    expect(result.stdout).toContain('--brain-lock');
    expect(result.stdout).toContain('unsafe');
  }, 30_000);

  it('moves a complete legacy install so the next load uses canonical paths', async ({ signal }) => {
    const paths = workspace();
    const legacyData = path.join(paths.home, '.sandbox-harness');
    const legacyConfigDir = path.join(paths.configHome, 'sandbox-harness');
    const legacyStateDir = path.join(paths.stateHome, 'sandbox-harness');
    const legacyDb = path.join(paths.cwd, 'sandbox-harness.sqlite');

    write(path.join(legacyData, 'requests', 'req-1', 'session.json'), '{"sessionId":"s1"}');
    write(path.join(legacyConfigDir, 'config.json'), '{"master":{}}');
    write(path.join(legacyConfigDir, 'process.json'), '{"version":1}');
    write(path.join(legacyStateDir, 'errors.log'), '{"source":"old"}\n');

    const db = new Database(legacyDb);
    db.exec('CREATE TABLE markers (id INTEGER PRIMARY KEY, value TEXT NOT NULL)');
    db.prepare('INSERT INTO markers (value) VALUES (?)').run('kept');
    db.close();

    const env = {
      XDG_CONFIG_HOME: paths.configHome,
      XDG_STATE_HOME: paths.stateHome,
    };
    const before = loadConfig(env, paths.cwd, paths.home);
    expect(before.dataDir).toBe(legacyData);
    expect(before.configPath).toBe(path.join(legacyConfigDir, 'config.json'));
    expect(before.processPath).toBe(path.join(legacyConfigDir, 'process.json'));
    expect(before.errorLogPath).toBe(path.join(legacyStateDir, 'errors.log'));
    expect(before.dbPath).toBe(legacyDb);
    expect(before.legacyPaths).toEqual([
      legacyData,
      path.join(legacyConfigDir, 'config.json'),
      path.join(legacyConfigDir, 'process.json'),
      path.join(legacyStateDir, 'errors.log'),
      legacyDb,
    ]);
    const warning = legacyPathWarning(before.legacyPaths);
    expect(warning).not.toBeNull();
    for (const legacyPath of before.legacyPaths) expect(warning).toContain(legacyPath);

    const result = await run(paths, [], { signal });

    expect(result.status).toBe(0);
    expect(result.stdout).toContain('migration complete');

    const after = loadConfig(env, paths.cwd, paths.home);
    expect(after.dataDir).toBe(path.join(paths.home, '.agent-process-segments'));
    expect(after.configPath).toBe(
      path.join(paths.configHome, 'agent-process-segments', 'config.json'),
    );
    expect(after.processPath).toBe(
      path.join(paths.configHome, 'agent-process-segments', 'process.json'),
    );
    expect(after.errorLogPath).toBe(
      path.join(paths.stateHome, 'agent-process-segments', 'errors.log'),
    );
    expect(after.dbPath).toBe(path.join(paths.cwd, 'agent-process-segments.sqlite'));
    expect(after.legacyPaths).toEqual([]);

    const migrated = new Database(after.dbPath, { readonly: true });
    try {
      expect(migrated.prepare('SELECT value FROM markers').pluck().get()).toBe('kept');
    } finally {
      migrated.close();
    }

    const second = await run(paths, [], { signal });
    expect(second.status).toBe(0);
    expect(second.stdout).toContain('nothing to migrate');
  }, 30_000);
});
