import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync, writeFileSync } from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { DaemonTerminal, TerminalUnavailableError } from '../src/terminal/client.js';
import {
  TERMINAL_PROTOCOL_VERSION,
  createFrameDecoder,
  encodeFrame,
  type TerminalRequest,
} from '../src/terminal/protocol.js';
import { startTerminalDaemon, type TerminalDaemon } from '../src/terminal/daemon.js';
import { TerminalError } from '../src/terminal/store.js';
import type { TerminalStreamEvent } from '../src/terminal/types.js';
import { expectProcessGone, PROCESS_GONE_TIMEOUT_MS } from './process-gone.js';
import { modeOf, tmpDir } from './tmp.js';

const WAIT_TIMEOUT_MS = 2000;
const DAEMON_START_TIMEOUT_MS = 15_000;
const repoRoot = fileURLToPath(new URL('../../../', import.meta.url));
const openDaemons: TerminalDaemon[] = [];
const openChildren: ChildProcess[] = [];
let sizeMarker = 0;

interface FakeConnection {
  socket: net.Socket;
  closed: boolean;
  send(message: unknown): void;
}

interface FakeRequest {
  frame: TerminalRequest;
  connection: FakeConnection;
}

interface FakeDaemon {
  connections: FakeConnection[];
  requests: FakeRequest[];
  close(): Promise<void>;
}

const openFakeDaemons: FakeDaemon[] = [];

async function expectDaemonSize(
  write: (data: string) => void,
  events: TerminalStreamEvent[],
  cols: number,
  rows: number,
): Promise<void> {
  const marker = `APS_DAEMON_SIZE_${(sizeMarker += 1)}`;
  write(`printf "${marker}:%s\\n" "$(stty size)"\n`);
  await vi.waitFor(
    () =>
      expect(
        events.some((event) => event.t === 'data' && event.data.includes(`${marker}:${rows} ${cols}`)),
      ).toBe(true),
    { timeout: WAIT_TIMEOUT_MS },
  );
}

afterEach(async () => {
  for (const daemon of openFakeDaemons.splice(0)) await daemon.close();
  for (const daemon of openDaemons.splice(0)) await daemon.close();
  for (const child of openChildren.splice(0)) {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
  }
});

function client(socketPath: string, cwd: string): DaemonTerminal {
  return new DaemonTerminal({ socketPath, cwd, enabled: true, timeoutMs: 500 });
}

async function start(socketPath: string, cwd: string): Promise<TerminalDaemon> {
  const daemon = await startTerminalDaemon({
    socketPath,
    enabled: true,
    cwd,
    log: () => {},
  });
  openDaemons.push(daemon);
  return daemon;
}

async function startFakeDaemon(
  socketPath: string,
  onRequest: (request: FakeRequest) => void = () => {},
): Promise<FakeDaemon> {
  const connections: FakeConnection[] = [];
  const requests: FakeRequest[] = [];
  const sockets = new Set<net.Socket>();
  const server = net.createServer((socket) => {
    sockets.add(socket);
    const connection: FakeConnection = {
      socket,
      closed: false,
      send: (message) => {
        if (!socket.destroyed) socket.write(encodeFrame(message));
      },
    };
    connections.push(connection);
    socket.on('close', () => {
      connection.closed = true;
      sockets.delete(socket);
    });
    socket.on('error', () => {
      // Client teardown is expected to reset the accepted socket.
    });
    const decoder = createFrameDecoder(
      (message) => {
        if (typeof message !== 'object' || message === null) return;
        const frame = message as TerminalRequest;
        if (typeof frame.id !== 'string') return;
        if (frame.op === 'hello') {
          connection.send({
            id: frame.id,
            ok: true,
            protocol: TERMINAL_PROTOCOL_VERSION,
            result: { protocol: TERMINAL_PROTOCOL_VERSION },
          });
          return;
        }
        const request = { frame, connection };
        requests.push(request);
        onRequest(request);
      },
      () => {
        // The client only sends protocol frames; assertions catch malformed output.
      },
    );
    socket.on('data', decoder);
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(socketPath, () => {
      server.off('error', reject);
      resolve();
    });
  });
  let closing: Promise<void> | null = null;
  return {
    connections,
    requests,
    close: () => {
      closing ??= new Promise<void>((resolve) => {
        for (const socket of [...sockets]) socket.destroy();
        if (!server.listening) {
          resolve();
          return;
        }
        server.close(() => resolve());
      });
      return closing;
    },
  };
}

describe('terminal daemon', () => {
  it('creates, lists, attaches, closes, and reports persistent status', async () => {
    const cwd = tmpDir('terminal-daemon-cwd');
    const socketPath = path.join(tmpDir('terminal-daemon'), 'terminal.sock');
    await start(socketPath, cwd);
    const terminal = client(socketPath, cwd);

    const status = await terminal.status();
    expect(status).toMatchObject({
      available: true,
      persistent: true,
      sessions: 0,
      alive: 0,
      exited: 0,
    });
    expect(status).not.toHaveProperty('unavailableReason');

    const created = await terminal.create({ cols: 80, rows: 24 });
    expect(created.cwd).toBe(cwd);
    expect(await terminal.status()).toMatchObject({ sessions: 1, alive: 1, exited: 0 });
    expect(await terminal.list()).toHaveLength(1);

    const events: TerminalStreamEvent[] = [];
    const attachment = await terminal.attach(created.id, (event) => events.push(event));
    expect(attachment).not.toBeNull();
    expect(events[0]).toMatchObject({ t: 'ready', session: { id: created.id } });
    attachment?.write('printf "DAEMON_OK\\n"\n');
    await vi.waitFor(
      () =>
        expect(
          events.some(
            (event) => event.t === 'data' && event.data.includes('DAEMON_OK'),
          ),
        ).toBe(true),
      { timeout: WAIT_TIMEOUT_MS },
    );
    attachment?.detach();

    expect(await terminal.close(created.id)).toBe(true);
    expect(await terminal.close(created.id)).toBe(false);
    expect(await terminal.list()).toEqual([]);
    await expectProcessGone(created.pid);
  }, PROCESS_GONE_TIMEOUT_MS + DAEMON_START_TIMEOUT_MS + WAIT_TIMEOUT_MS);

  it('ensures one session and closes only when unattached', async () => {
    const cwd = tmpDir('terminal-daemon-cwd');
    const socketPath = path.join(tmpDir('terminal-daemon'), 'terminal.sock');
    await start(socketPath, cwd);
    const terminal = client(socketPath, cwd);

    const first = await terminal.ensure({ cols: 80, rows: 24 });
    expect(first.created).toBe(true);
    expect(first.sessions).toHaveLength(1);

    const second = await terminal.ensure({ cols: 80, rows: 24 });
    expect(second.created).toBe(false);
    expect(second.session.id).toBe(first.session.id);
    expect(await terminal.list()).toHaveLength(1);

    const attachment = await terminal.attach(first.session.id, () => {});
    expect(attachment).not.toBeNull();
    expect(await terminal.closeIfUnattached(first.session.id)).toBe('attached');
    expect(await terminal.list()).toHaveLength(1);

    attachment?.detach();
    await vi.waitFor(
      async () =>
        expect(await terminal.closeIfUnattached(first.session.id)).toBe('closed'),
      { timeout: WAIT_TIMEOUT_MS },
    );
    expect(await terminal.list()).toEqual([]);
    expect(await terminal.closeIfUnattached('ghost')).toBe('missing');
  }, 30_000);

  it('shares one session across concurrent ensure calls from separate clients', async () => {
    const cwd = tmpDir('terminal-daemon-cwd');
    const socketPath = path.join(tmpDir('terminal-daemon'), 'terminal.sock');
    await start(socketPath, cwd);
    const first = client(socketPath, cwd);
    const second = client(socketPath, cwd);

    const [a, b] = await Promise.all([
      first.ensure({ cols: 80, rows: 24 }),
      second.ensure({ cols: 80, rows: 24 }),
    ]);

    expect(new Set([a.session.id, b.session.id]).size).toBe(1);
    expect([a.created, b.created].filter(Boolean)).toHaveLength(1);
    expect(a.sessions).toHaveLength(1);
    expect(b.sessions).toHaveLength(1);
    const listed = await first.list();
    expect(listed).toHaveLength(1);
    expect(listed[0]?.id).toBe(a.session.id);

    expect(await first.close(a.session.id)).toBe(true);
    await first.dispose();
    await second.dispose();
  }, 30_000);

  it('reuses one session across concurrent ensure calls at the cap', async () => {
    const cwd = tmpDir('terminal-daemon-cwd');
    const socketPath = path.join(tmpDir('terminal-daemon'), 'terminal.sock');
    await start(socketPath, cwd);
    const first = client(socketPath, cwd);
    const second = client(socketPath, cwd);
    for (let index = 0; index < 4; index += 1) {
      await first.create({ cols: 80, rows: 24 });
    }

    const [a, b] = await Promise.all([
      first.ensure({ cols: 80, rows: 24 }),
      second.ensure({ cols: 80, rows: 24 }),
    ]);

    expect(a.created).toBe(false);
    expect(b.created).toBe(false);
    expect(a.session.id).toBe(b.session.id);
    expect(await first.list()).toHaveLength(4);

    for (const session of await first.list()) await first.close(session.id);
    await first.dispose();
    await second.dispose();
  }, 30_000);

  it('forwards focus and keeps the focused attachment as the resize owner', async () => {
    const cwd = tmpDir('terminal-daemon-cwd');
    const socketPath = path.join(tmpDir('terminal-daemon'), 'terminal.sock');
    await start(socketPath, cwd);
    const terminal = client(socketPath, cwd);

    const eventsA: TerminalStreamEvent[] = [];
    const eventsB: TerminalStreamEvent[] = [];
    const created = await terminal.create({ cols: 80, rows: 24 });
    const first = await terminal.attach(created.id, (event) => eventsA.push(event), {
      cols: 80,
      rows: 24,
    });
    expect(first).not.toBeNull();
    first?.focus(80, 24);
    await expectDaemonSize((data) => first?.write(data), eventsA, 80, 24);

    const second = await terminal.attach(created.id, (event) => eventsB.push(event), {
      cols: 120,
      rows: 40,
    });
    expect(second).not.toBeNull();
    await expectDaemonSize((data) => second?.write(data), eventsB, 80, 24);

    second?.resize(120, 40);
    await expectDaemonSize((data) => second?.write(data), eventsB, 80, 24);

    second?.focus(120, 40);
    await expectDaemonSize((data) => second?.write(data), eventsB, 120, 40);

    first?.resize(100, 30);
    await expectDaemonSize((data) => first?.write(data), eventsA, 120, 40);

    first?.detach();
    second?.detach();
    await terminal.dispose();
  }, 30_000);

  it('keeps an exited session visible across a client restart', async () => {
    const cwd = tmpDir('terminal-daemon-cwd');
    const socketPath = path.join(tmpDir('terminal-daemon'), 'terminal.sock');
    await start(socketPath, cwd);
    const first = client(socketPath, cwd);
    const created = await first.create({ cols: 80, rows: 24 });

    const events: TerminalStreamEvent[] = [];
    const attachment = await first.attach(created.id, (event) => events.push(event));
    attachment?.write('exit\n');
    await vi.waitFor(() => expect(events.some((event) => event.t === 'exit')).toBe(true), {
      timeout: WAIT_TIMEOUT_MS,
    });
    attachment?.detach();
    await first.dispose();

    const restarted = client(socketPath, cwd);
    const listed = await restarted.list();
    expect(listed[0]).toMatchObject({ id: created.id, alive: false });
    expect(listed[0]?.exitCode).not.toBeNull();
    expect(await restarted.status()).toMatchObject({ sessions: 1, alive: 0, exited: 1 });
    expect(await restarted.close(created.id)).toBe(true);
    await restarted.dispose();
  }, 30_000);

  it('keeps sessions and scrollback when the brain client is replaced', async () => {
    const cwd = tmpDir('terminal-daemon-cwd');
    const socketPath = path.join(tmpDir('terminal-daemon'), 'terminal.sock');
    await start(socketPath, cwd);
    const first = client(socketPath, cwd);
    const created = await first.create({ cols: 80, rows: 24 });

    const events: TerminalStreamEvent[] = [];
    const attachment = await first.attach(created.id, (event) => events.push(event));
    attachment?.write('printf "AFTER_RESTART\\n"\n');
    await vi.waitFor(
      () =>
        expect(
          events.some(
            (event) => event.t === 'data' && event.data.includes('AFTER_RESTART'),
          ),
        ).toBe(true),
      { timeout: WAIT_TIMEOUT_MS },
    );
    attachment?.detach();
    await first.dispose();

    const second = client(socketPath, cwd);
    const ensured = await second.ensure({ cols: 80, rows: 24 });
    expect(ensured.created).toBe(false);
    expect(ensured.session.id).toBe(created.id);
    expect(ensured.sessions).toHaveLength(1);

    const listed = await second.list();
    expect(listed).toHaveLength(1);
    expect(listed[0]).toMatchObject({
      id: created.id,
      pid: created.pid,
      alive: true,
      attached: 0,
    });

    const replayed: TerminalStreamEvent[] = [];
    const reattached = await second.attach(created.id, (event) => replayed.push(event));
    await vi.waitFor(
      () =>
        expect(
          replayed.some(
            (event) => event.t === 'buffer' && event.data.includes('AFTER_RESTART'),
          ),
        ).toBe(true),
      { timeout: WAIT_TIMEOUT_MS },
    );
    reattached?.write('printf "INPUT_STILL_WORKS\\n"\n');
    await vi.waitFor(
      () =>
        expect(
          replayed.some(
            (event) => event.t === 'data' && event.data.includes('INPUT_STILL_WORKS'),
          ),
        ).toBe(true),
      { timeout: WAIT_TIMEOUT_MS },
    );

    reattached?.detach();
    await second.close(created.id);
    await second.dispose();
  }, 30_000);

  it('binds an owner-only socket and rejects an over-long path', async () => {
    const cwd = tmpDir('terminal-daemon-cwd');
    const socketDir = tmpDir('terminal-daemon-mode');
    const socketPath = path.join(socketDir, 'terminal.sock');
    await start(socketPath, cwd);

    expect(modeOf(socketPath)).toBe(0o600);
    expect(modeOf(socketDir)).toBe(0o700);

    const tooLong = path.join(tmpDir('terminal-daemon-long'), `${'x'.repeat(120)}.sock`);
    await expect(
      startTerminalDaemon({ socketPath: tooLong, enabled: true, cwd, log: () => {} }),
    ).rejects.toThrowError(/too long/);
  }, 30_000);

  it('refuses a second live daemon and replaces a stale socket file', async () => {
    const cwd = tmpDir('terminal-daemon-cwd');
    const socketPath = path.join(tmpDir('terminal-daemon'), 'terminal.sock');
    await start(socketPath, cwd);
    await expect(
      startTerminalDaemon({ socketPath, enabled: true, cwd, log: () => {} }),
    ).rejects.toThrowError(/already running/);

    const staleDir = tmpDir('terminal-daemon-stale');
    const staleSocket = path.join(staleDir, 'terminal.sock');
    writeFileSync(staleSocket, 'stale');
    await start(staleSocket, cwd);
    expect(await client(staleSocket, cwd).status()).toMatchObject({ available: true });
    expect(existsSync(staleSocket)).toBe(true);
  }, 30_000);

  it('rejects a protocol mismatch instead of hanging', async () => {
    const cwd = tmpDir('terminal-daemon-cwd');
    const socketPath = path.join(tmpDir('terminal-daemon'), 'terminal.sock');
    await start(socketPath, cwd);
    const socket = net.createConnection({ path: socketPath });
    const response = await new Promise<Record<string, unknown>>((resolve, reject) => {
      socket.on(
        'data',
        createFrameDecoder(
          (message) => {
            resolve(message as Record<string, unknown>);
            socket.destroy();
          },
          reject,
        ),
      );
      socket.on('error', reject);
      socket.on('close', () => reject(new Error('closed before protocol error')));
      socket.on('connect', () => {
        socket.write(encodeFrame({ id: 'h1', op: 'hello', protocol: 99 }));
      });
    });
    expect(response).toMatchObject({
      id: 'h1',
      ok: false,
      error: { code: 'protocol' },
    });
  }, 30_000);

  it('survives a real daemon process and a client restart', async () => {
    const cwd = tmpDir('terminal-daemon-cwd');
    const socketDir = tmpDir('terminal-daemon-child');
    const socketPath = path.join(socketDir, 'terminal.sock');
    const dataDir = path.join(socketDir, 'data');
    const daemonMain = path.join(repoRoot, 'src/server/src/terminal/daemon-main.ts');
    const child = spawn(process.execPath, ['--import', 'tsx', daemonMain], {
      cwd: repoRoot,
      env: {
        ...process.env,
        APS_DATA_DIR: dataDir,
        APS_TERMINAL_SOCKET: socketPath,
        APS_TERMINAL_CWD: cwd,
        APS_TERMINAL: '1',
        APS_TERMINAL_DAEMON: '1',
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    openChildren.push(child);
    let stderr = '';
    child.stderr?.on('data', (chunk: Buffer) => {
      stderr += chunk.toString();
    });

    const terminal = client(socketPath, cwd);
    await vi.waitFor(
      async () => {
        if (child.exitCode !== null) {
          throw new Error(`terminal daemon exited early: ${stderr}`);
        }
        expect((await terminal.status()).available).toBe(true);
      },
      { timeout: DAEMON_START_TIMEOUT_MS, interval: 100 },
    );

    const created = await terminal.create({ cols: 80, rows: 24 });
    const events: TerminalStreamEvent[] = [];
    const attachment = await terminal.attach(created.id, (event) => events.push(event));
    attachment?.write('printf "CHILD_DAEMON_OK\\n"\n');
    await vi.waitFor(
      () =>
        expect(
          events.some(
            (event) => event.t === 'data' && event.data.includes('CHILD_DAEMON_OK'),
          ),
        ).toBe(true),
      { timeout: WAIT_TIMEOUT_MS },
    );
    attachment?.detach();
    await terminal.dispose();

    const restarted = client(socketPath, cwd);
    const listed = await restarted.list();
    expect(listed[0]).toMatchObject({ id: created.id, pid: created.pid, alive: true });
    const replay: TerminalStreamEvent[] = [];
    const reattached = await restarted.attach(created.id, (event) => replay.push(event));
    await vi.waitFor(
      () =>
        expect(
          replay.some(
            (event) => event.t === 'buffer' && event.data.includes('CHILD_DAEMON_OK'),
          ),
        ).toBe(true),
      { timeout: WAIT_TIMEOUT_MS },
    );
    reattached?.detach();
    await restarted.close(created.id);
    await restarted.dispose();

    child.kill('SIGTERM');
    await vi.waitFor(() => expect(child.exitCode ?? child.signalCode).not.toBeNull(), {
      timeout: WAIT_TIMEOUT_MS,
    });
  }, DAEMON_START_TIMEOUT_MS + WAIT_TIMEOUT_MS);

  it('reports a disabled client without dialing the daemon', async () => {
    const cwd = tmpDir('terminal-daemon-cwd');
    const socketPath = path.join(tmpDir('terminal-daemon-disabled'), 'missing.sock');
    const terminal = new DaemonTerminal({
      socketPath,
      cwd,
      enabled: false,
      timeoutMs: 500,
    });
    expect(await terminal.status()).toEqual({
      available: false,
      cwd,
      sessions: 0,
      alive: 0,
      exited: 0,
      persistent: false,
      unavailableReason: 'disabled',
    });
  });

  it('reports an unavailable error when no daemon is listening', async () => {
    const cwd = tmpDir('terminal-daemon-cwd');
    const socketPath = path.join(tmpDir('terminal-daemon-missing'), 'missing.sock');
    const terminal = client(socketPath, cwd);
    expect(await terminal.status()).toEqual({
      available: false,
      cwd,
      sessions: 0,
      alive: 0,
      exited: 0,
      persistent: false,
      unavailableReason: 'daemon-unavailable',
    });
    await expect(terminal.create()).rejects.toBeInstanceOf(TerminalUnavailableError);
  });

  it('reports a reachable daemon with terminals disabled as disabled', async () => {
    const cwd = tmpDir('terminal-daemon-cwd');
    const socketPath = path.join(tmpDir('terminal-daemon-store-disabled'), 'terminal.sock');
    openDaemons.push(
      await startTerminalDaemon({ socketPath, enabled: false, cwd, log: () => {} }),
    );
    const terminal = client(socketPath, cwd);
    expect(await terminal.status()).toMatchObject({
      available: false,
      persistent: true,
      sessions: 0,
      alive: 0,
      exited: 0,
      unavailableReason: 'disabled',
    });
  }, 30_000);
});

describe('terminal daemon client disposal', () => {
  it('rejects in-flight RPCs and closes their sockets when disposed', async () => {
    const cwd = tmpDir('terminal-daemon-cwd');
    const socketPath = path.join(tmpDir('terminal-daemon-fake'), 'terminal.sock');
    const daemon = await startFakeDaemon(socketPath);
    openFakeDaemons.push(daemon);
    const terminal = new DaemonTerminal({
      socketPath,
      cwd,
      enabled: true,
      timeoutMs: 60_000,
    });

    const pending = terminal.list();
    const rejection = pending.then(
      () => null,
      (error: unknown) => error,
    );
    await vi.waitFor(
      () => expect(daemon.requests.map((request) => request.frame.op)).toContain('list'),
      { timeout: WAIT_TIMEOUT_MS },
    );
    const connection = daemon.connections[0];
    expect(connection).toBeDefined();

    await terminal.dispose();
    expect(await rejection).toBeInstanceOf(TerminalUnavailableError);
    await vi.waitFor(() => expect(connection?.closed).toBe(true), {
      timeout: WAIT_TIMEOUT_MS,
    });
    await terminal.dispose();
  }, WAIT_TIMEOUT_MS * 2);

  it('rejects new requests without connecting after dispose', async () => {
    const cwd = tmpDir('terminal-daemon-cwd');
    const socketPath = path.join(tmpDir('terminal-daemon-fake'), 'terminal.sock');
    const daemon = await startFakeDaemon(socketPath);
    openFakeDaemons.push(daemon);
    const terminal = client(socketPath, cwd);

    await terminal.dispose();
    await terminal.dispose();
    await expect(terminal.list()).rejects.toBeInstanceOf(TerminalUnavailableError);
    await expect(terminal.create()).rejects.toBeInstanceOf(TerminalUnavailableError);
    expect(await terminal.status()).toMatchObject({
      available: false,
      unavailableReason: 'daemon-unavailable',
    });
    expect(daemon.connections).toHaveLength(0);
  }, WAIT_TIMEOUT_MS * 2);

  it('closes established attachments without delivering an error event', async () => {
    const cwd = tmpDir('terminal-daemon-cwd');
    const socketPath = path.join(tmpDir('terminal-daemon-fake'), 'terminal.sock');
    const daemon = await startFakeDaemon(socketPath, (request) => {
      if (request.frame.op === 'attach') {
        request.connection.send({
          t: 'ready',
          session: { id: 'session-1' },
        });
      }
    });
    openFakeDaemons.push(daemon);
    const terminal = client(socketPath, cwd);
    const events: TerminalStreamEvent[] = [];

    const attachment = await terminal.attach('session-1', (event) => events.push(event), {
      cols: 80,
      rows: 24,
    });
    expect(attachment).not.toBeNull();
    expect(events[0]).toMatchObject({ t: 'ready' });
    const connection = daemon.connections[0];
    expect(connection).toBeDefined();

    await terminal.dispose();
    await vi.waitFor(() => expect(connection?.closed).toBe(true), {
      timeout: WAIT_TIMEOUT_MS,
    });
    await new Promise((resolve) => setImmediate(resolve));
    expect(events.some((event) => event.t === 'error')).toBe(false);
  }, WAIT_TIMEOUT_MS * 2);

  it('preserves RPC success, error mapping, and timeout handling', async () => {
    const cwd = tmpDir('terminal-daemon-cwd');
    const socketPath = path.join(tmpDir('terminal-daemon-fake'), 'terminal.sock');
    const daemon = await startFakeDaemon(socketPath, (request) => {
      const id = request.frame.id;
      if (request.frame.op === 'list') {
        request.connection.send({ id, ok: true, result: [] });
      } else if (request.frame.op === 'create') {
        request.connection.send({
          id,
          ok: false,
          error: { code: 'terminal', message: 'bad shell' },
        });
      } else if (request.frame.op === 'close') {
        request.connection.send({
          id,
          ok: false,
          error: { code: 'unavailable', message: 'daemon gone' },
        });
      }
      // listHarness is deliberately left unanswered to exercise the timeout.
    });
    openFakeDaemons.push(daemon);

    const terminal = client(socketPath, cwd);
    expect(await terminal.list()).toEqual([]);
    await expect(terminal.create()).rejects.toBeInstanceOf(TerminalError);
    await expect(terminal.close('missing')).rejects.toBeInstanceOf(TerminalUnavailableError);
    await terminal.dispose();

    const timingOut = new DaemonTerminal({
      socketPath,
      cwd,
      enabled: true,
      timeoutMs: 50,
    });
    await expect(timingOut.listHarness()).rejects.toThrow(
      'terminal daemon did not respond within 50ms',
    );
    await timingOut.dispose();
  }, WAIT_TIMEOUT_MS * 2);
});

describe('terminal daemon harness sessions', () => {
  it('ensures one harness session per key, keeps it out of the shell list, and stops it', async () => {
    const cwd = tmpDir('terminal-harness-cwd');
    const socketPath = path.join(tmpDir('terminal-daemon'), 'terminal.sock');
    await start(socketPath, cwd);
    const terminal = client(socketPath, cwd);
    const spec = {
      key: 'request:req-1',
      cwd,
      command: process.execPath,
      args: ['-e', "process.stdout.write('harness ready\\n'); setInterval(() => {}, 1000);"],
      env: { APS_HARNESS_TEST: '1' },
      meta: {
        scope: 'request' as const,
        requestId: 'req-1',
        harness: 'opencode',
        sessionId: 'ses_1',
        fingerprint: 'fp-1',
      },
    };

    const first = await terminal.ensureHarness(spec);
    expect(first.created).toBe(true);
    expect(first.session).toMatchObject({ kind: 'harness', key: 'request:req-1' });
    expect(await terminal.list()).toEqual([]);
    expect((await terminal.status()).sessions).toBe(0);
    expect(await terminal.listHarness('request:req-1')).toHaveLength(1);

    const again = await terminal.ensureHarness(spec);
    expect(again.created).toBe(false);
    expect(again.session.id).toBe(first.session.id);

    expect(await terminal.stopHarness('request:req-1')).toBe(true);
    expect(await terminal.listHarness('request:req-1')).toEqual([]);
  }, 30_000);
});
