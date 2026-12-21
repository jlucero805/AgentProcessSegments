import { chmodSync, existsSync, mkdirSync, unlinkSync } from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import {
  TERMINAL_DAEMON_VERSION,
  TERMINAL_PROTOCOL_VERSION,
  createFrameDecoder,
  encodeFrame,
  type TerminalErrorBody,
  type TerminalResponse,
} from './protocol.js';
import { SessionStore, TerminalError, type SessionAttachment } from './store.js';
import type { TerminalHarnessSpec, TerminalStreamEvent } from './types.js';

const MAX_SOCKET_PATH_BYTES = 107;
const PROBE_TIMEOUT_MS = 250;

interface TerminalDaemonOptions {
  socketPath: string;
  enabled: boolean;
  cwd: string;
  log?: (line: string) => void;
  /** Override the store in tests; production owns a store per daemon socket. */
  store?: SessionStore;
}

export interface TerminalDaemon {
  server: net.Server;
  store: SessionStore;
  socketPath: string;
  close: () => Promise<void>;
}

function send(socket: net.Socket, value: unknown): void {
  if (socket.destroyed) return;
  try {
    socket.write(encodeFrame(value));
  } catch {
    // A client that vanished must not take down the daemon.
  }
}

function fail(socket: net.Socket, id: string, error: TerminalErrorBody): void {
  send(socket, { id, ok: false, error } satisfies TerminalResponse);
}

function ok(socket: net.Socket, id: string, result: unknown): void {
  send(socket, { id, ok: true, result } satisfies TerminalResponse);
}

function socketIsLive(socketPath: string): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = net.createConnection({ path: socketPath });
    let settled = false;
    const finish = (live: boolean): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.destroy();
      resolve(live);
    };
    const timer = setTimeout(() => finish(false), PROBE_TIMEOUT_MS);
    socket.once('connect', () => finish(true));
    socket.once('error', () => finish(false));
  });
}

function prepareSocketPath(socketPath: string): void {
  if (Buffer.byteLength(socketPath) > MAX_SOCKET_PATH_BYTES) {
    throw new Error(
      `terminal socket path is too long (${Buffer.byteLength(socketPath)} bytes; max ${MAX_SOCKET_PATH_BYTES}): ${socketPath}`,
    );
  }
  mkdirSync(path.dirname(socketPath), { recursive: true, mode: 0o700 });
}

/**
 * The browser never reaches this parser: the brain builds the launch spec from
 * the request. Still validate every field before spawning a PTY so a malformed
 * client or a version skew cannot turn into a shell with an empty command.
 */
function parseHarnessSpec(value: unknown): TerminalHarnessSpec | null {
  if (typeof value !== 'object' || value === null) return null;
  const record = value as Record<string, unknown>;
  const meta = record['meta'];
  if (typeof meta !== 'object' || meta === null) return null;
  const metaRecord = meta as Record<string, unknown>;
  if (
    typeof record['key'] !== 'string' ||
    typeof record['cwd'] !== 'string' ||
    typeof record['command'] !== 'string' ||
    record['command'] === '' ||
    !Array.isArray(record['args']) ||
    !record['args'].every((arg) => typeof arg === 'string') ||
    (record['unsetEnv'] !== undefined &&
      (!Array.isArray(record['unsetEnv']) ||
        !record['unsetEnv'].every((entry) => typeof entry === 'string'))) ||
    typeof record['env'] !== 'object' ||
    record['env'] === null ||
    Object.values(record['env'] as Record<string, unknown>).some(
      (entry) => typeof entry !== 'string',
    ) ||
    metaRecord['scope'] !== 'request' ||
    typeof metaRecord['requestId'] !== 'string' ||
    typeof metaRecord['harness'] !== 'string' ||
    typeof metaRecord['sessionId'] !== 'string' ||
    typeof metaRecord['fingerprint'] !== 'string'
  ) {
    return null;
  }
  return {
    key: record['key'],
    cwd: record['cwd'],
    command: record['command'],
    args: record['args'] as string[],
    env: record['env'] as Record<string, string>,
    ...(Array.isArray(record['unsetEnv'])
      ? { unsetEnv: record['unsetEnv'] as string[] }
      : {}),
    ...(typeof record['cols'] === 'number' ? { cols: record['cols'] } : {}),
    ...(typeof record['rows'] === 'number' ? { rows: record['rows'] } : {}),
    meta: {
      scope: 'request',
      requestId: metaRecord['requestId'],
      harness: metaRecord['harness'],
      sessionId: metaRecord['sessionId'],
      fingerprint: metaRecord['fingerprint'],
    },
  };
}

function attachStream(
  store: SessionStore,
  socket: net.Socket,
  sessionId: string,
  cols: number | undefined,
  rows: number | undefined,
): SessionAttachment | null {
  const attachment = store.attach(sessionId, (event) => {
    send(socket, event satisfies TerminalStreamEvent);
    if (event.t === 'closed') socket.end();
  });
  if (!attachment) {
    send(socket, { t: 'error', message: 'terminal session not found' });
    socket.end();
    return null;
  }

  if (cols !== undefined || rows !== undefined) {
    attachment.resize(cols ?? 100, rows ?? 30);
  }

  send(socket, { t: 'ready', session: attachment.session });
  if (attachment.buffer !== '') send(socket, { t: 'buffer', data: attachment.buffer });
  if (!attachment.session.alive) {
    send(socket, { t: 'exit', code: attachment.session.exitCode });
  }

  socket.once('close', () => attachment.detach());
  return attachment;
}

function handleConnection(
  store: SessionStore,
  socket: net.Socket,
  log: (line: string) => void,
): void {
  let hello = false;
  let attached: SessionAttachment | null = null;

  const decoder = createFrameDecoder(
    (message) => {
      if (typeof message !== 'object' || message === null) {
        socket.destroy();
        return;
      }
      const frame = message as Record<string, unknown>;

      if (attached !== null) {
        if (frame.type === 'input' && typeof frame.data === 'string') {
          attached.write(frame.data);
        } else if (frame.type === 'resize') {
          const cols = Number(frame.cols);
          const rows = Number(frame.rows);
          if (Number.isFinite(cols) && Number.isFinite(rows)) attached.resize(cols, rows);
        } else if (frame.type === 'focus') {
          const cols = Number(frame.cols);
          const rows = Number(frame.rows);
          if (Number.isFinite(cols) && Number.isFinite(rows)) attached.focus(cols, rows);
          else attached.focus();
        }
        return;
      }

      const id = typeof frame.id === 'string' ? frame.id : '';

      if (!hello) {
        if (frame.op !== 'hello' || frame.protocol !== TERMINAL_PROTOCOL_VERSION) {
          fail(socket, id, {
            code: 'protocol',
            message: `terminal daemon protocol ${TERMINAL_PROTOCOL_VERSION} required`,
          });
          socket.end();
          return;
        }
        hello = true;
        send(socket, {
          id,
          ok: true,
          protocol: TERMINAL_PROTOCOL_VERSION,
          version: TERMINAL_DAEMON_VERSION,
          result: { protocol: TERMINAL_PROTOCOL_VERSION, version: TERMINAL_DAEMON_VERSION },
        } satisfies TerminalResponse);
        return;
      }

      if (frame.op === 'hello') {
        send(socket, {
          id,
          ok: true,
          protocol: TERMINAL_PROTOCOL_VERSION,
          version: TERMINAL_DAEMON_VERSION,
          result: { protocol: TERMINAL_PROTOCOL_VERSION, version: TERMINAL_DAEMON_VERSION },
        } satisfies TerminalResponse);
        return;
      }

      if (frame.op === 'status') {
        ok(socket, id, store.status());
        return;
      }
      if (frame.op === 'list') {
        ok(socket, id, store.list());
        return;
      }
      if (frame.op === 'listHarness') {
        const key = typeof frame.key === 'string' ? frame.key : undefined;
        ok(socket, id, store.listHarness(key));
        return;
      }
      if (frame.op === 'ensureHarness') {
        const spec = parseHarnessSpec(frame.spec);
        if (!spec) {
          fail(socket, id, { code: 'bad_request', message: 'invalid harness terminal spec' });
          return;
        }
        void store
          .ensureHarness(spec)
          .then((result) => ok(socket, id, result))
          .catch((error: unknown) => {
            if (error instanceof TerminalError) {
              fail(socket, id, { code: 'terminal', message: error.message });
            } else {
              log(`terminal ensureHarness failed: ${String(error)}`);
              fail(socket, id, {
                code: 'unavailable',
                message: 'terminal harness ensure failed',
              });
            }
          });
        return;
      }
      if (frame.op === 'stopHarness') {
        const key = typeof frame.key === 'string' ? frame.key : '';
        void store
          .stopHarness(key)
          .then((stopped) => ok(socket, id, stopped))
          .catch((error: unknown) => {
            if (error instanceof TerminalError) {
              fail(socket, id, { code: 'terminal', message: error.message });
              return;
            }
            log(`terminal stopHarness failed: ${String(error)}`);
            fail(socket, id, {
              code: 'unavailable',
              message: 'terminal harness stop failed',
            });
          });
        return;
      }
      if (frame.op === 'close') {
        const sessionId = typeof frame.sessionId === 'string' ? frame.sessionId : '';
        ok(socket, id, store.close(sessionId));
        return;
      }
      if (frame.op === 'closeIfUnattached') {
        const sessionId = typeof frame.sessionId === 'string' ? frame.sessionId : '';
        ok(socket, id, store.closeIfUnattached(sessionId));
        return;
      }
      if (frame.op === 'ensure') {
        try {
          ok(socket, id, store.ensure({
            cols: typeof frame.cols === 'number' ? frame.cols : undefined,
            rows: typeof frame.rows === 'number' ? frame.rows : undefined,
            cwd: typeof frame.cwd === 'string' ? frame.cwd : undefined,
          }));
        } catch (error) {
          if (error instanceof TerminalError) {
            fail(socket, id, { code: 'terminal', message: error.message });
          } else {
            log(`terminal ensure failed: ${String(error)}`);
            fail(socket, id, { code: 'unavailable', message: 'terminal ensure failed' });
          }
        }
        return;
      }
      if (frame.op === 'create') {
        try {
          ok(socket, id, store.create({
            cols: typeof frame.cols === 'number' ? frame.cols : undefined,
            rows: typeof frame.rows === 'number' ? frame.rows : undefined,
            cwd: typeof frame.cwd === 'string' ? frame.cwd : undefined,
          }));
        } catch (error) {
          if (error instanceof TerminalError) {
            fail(socket, id, { code: 'terminal', message: error.message });
          } else {
            log(`terminal create failed: ${String(error)}`);
            fail(socket, id, { code: 'unavailable', message: 'terminal create failed' });
          }
        }
        return;
      }
      if (frame.op === 'attach') {
        const sessionId = typeof frame.sessionId === 'string' ? frame.sessionId : '';
        const attachment = attachStream(
          store,
          socket,
          sessionId,
          typeof frame.cols === 'number' ? frame.cols : undefined,
          typeof frame.rows === 'number' ? frame.rows : undefined,
        );
        if (attachment) attached = attachment;
        return;
      }

      fail(socket, id, { code: 'bad_request', message: `unknown terminal op: ${String(frame.op)}` });
    },
    (error) => {
      log(error.message);
      socket.destroy();
    },
  );

  socket.on('data', decoder);
  socket.on('error', () => socket.destroy());
}

/**
 * Start the detached terminal daemon on a Unix socket. Binding the socket is the
 * single-instance lock; a stale file left by a crashed daemon is replaced only
 * after a connect probe fails.
 */
export async function startTerminalDaemon(options: TerminalDaemonOptions): Promise<TerminalDaemon> {
  prepareSocketPath(options.socketPath);
  const log = options.log ?? ((line: string) => console.error(line));

  if (existsSync(options.socketPath)) {
    if (await socketIsLive(options.socketPath)) {
      throw new Error(`terminal daemon already running at ${options.socketPath}`);
    }
    unlinkSync(options.socketPath);
  }

  const store = options.store ?? new SessionStore(options.enabled, options.cwd);
  const server = net.createServer((socket) => handleConnection(store, socket, log));

  await new Promise<void>((resolve, reject) => {
    const onError = (error: Error): void => {
      server.off('listening', onListening);
      reject(error);
    };
    const onListening = (): void => {
      server.off('error', onError);
      resolve();
    };
    server.once('error', onError);
    server.once('listening', onListening);
    server.listen(options.socketPath);
  });
  chmodSync(options.socketPath, 0o600);

  let closing: Promise<void> | null = null;
  return {
    server,
    store,
    socketPath: options.socketPath,
    close: async () => {
      if (closing) return closing;
      closing = (async () => {
        store.closeAll();
        await new Promise<void>((resolve) => server.close(() => resolve()));
        try {
          unlinkSync(options.socketPath);
        } catch {
          // Another process may already have removed it.
        }
      })();
      return closing;
    },
  };
}
