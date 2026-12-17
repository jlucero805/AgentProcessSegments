import { randomUUID } from 'node:crypto';
import net from 'node:net';
import type { ErrorSink } from '../logging/errors.js';
import { TerminalError } from './store.js';
import {
  TERMINAL_PROTOCOL_VERSION,
  createFrameDecoder,
  encodeFrame,
  type TerminalDaemonStatus,
  type TerminalErrorBody,
  type TerminalRequest,
  type TerminalResponse,
  type TerminalAttachmentFrame,
} from './protocol.js';
import type {
  TerminalAttachment,
  TerminalBackend,
  TerminalEnsureResult,
  TerminalHarnessSpec,
  TerminalOpenOptions,
  TerminalSessionInfo,
  TerminalStatus,
  TerminalStreamEvent,
} from './types.js';

export class TerminalUnavailableError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'TerminalUnavailableError';
  }
}

function responseError(error: TerminalErrorBody): Error {
  if (error.code === 'terminal') return new TerminalError(error.message);
  return new TerminalUnavailableError(error.message);
}

function isResponse(value: unknown): value is TerminalResponse {
  return (
    typeof value === 'object' &&
    value !== null &&
    typeof (value as { id?: unknown }).id === 'string' &&
    typeof (value as { ok?: unknown }).ok === 'boolean'
  );
}

interface DaemonTerminalOptions {
  socketPath: string;
  cwd: string;
  enabled: boolean;
  errors?: ErrorSink;
  timeoutMs?: number;
}

/**
 * Brain-side client for the detached terminal daemon. Each call dials the socket;
 * an attachment keeps one socket open for its stream. There is deliberately no
 * in-process fallback here: a missing daemon is reported as unavailable.
 */
export class DaemonTerminal implements TerminalBackend {
  private readonly socketPath: string;
  private readonly cwd: string;
  private readonly enabled: boolean;
  private readonly errors?: ErrorSink;
  private readonly timeoutMs: number;
  private readonly sockets = new Set<net.Socket>();
  private readonly pendingRequests = new Map<net.Socket, () => void>();
  private unavailableLogged = false;
  private disposed = false;

  constructor(options: DaemonTerminalOptions) {
    this.socketPath = options.socketPath;
    this.cwd = options.cwd;
    this.enabled = options.enabled;
    this.errors = options.errors;
    this.timeoutMs = options.timeoutMs ?? 2000;
  }

  async status(): Promise<TerminalStatus> {
    if (!this.enabled) {
      return {
        available: false,
        cwd: this.cwd,
        sessions: 0,
        alive: 0,
        exited: 0,
        persistent: false,
        unavailableReason: 'disabled',
      };
    }
    try {
      const result = await this.request<TerminalDaemonStatus>('status');
      this.markAvailable();
      // An older daemon predates the split counts; present its total as live so the
      // SPA keeps rendering the legacy badge instead of inventing dead sessions.
      return {
        available: result.available,
        ...(result.available
          ? {}
          : { unavailableReason: result.unavailableReason ?? ('disabled' as const) }),
        cwd: this.cwd,
        sessions: result.sessions,
        alive: result.alive ?? result.sessions,
        exited: result.exited ?? 0,
        persistent: true,
      };
    } catch (error) {
      this.noteFailure(error);
      return {
        available: false,
        cwd: this.cwd,
        sessions: 0,
        alive: 0,
        exited: 0,
        persistent: false,
        unavailableReason: 'daemon-unavailable',
      };
    }
  }

  async list(): Promise<TerminalSessionInfo[]> {
    if (!this.enabled) return [];
    try {
      const result = await this.request<TerminalSessionInfo[]>('list');
      this.markAvailable();
      return result;
    } catch (error) {
      this.noteFailure(error);
      throw error;
    }
  }

  async create(options: TerminalOpenOptions = {}): Promise<TerminalSessionInfo> {
    if (!this.enabled) throw new TerminalError('terminal is disabled');
    try {
      const result = await this.request<TerminalSessionInfo>('create', {
        cols: options.cols,
        rows: options.rows,
        cwd: options.cwd ?? this.cwd,
      });
      this.markAvailable();
      return result;
    } catch (error) {
      this.noteFailure(error);
      throw error;
    }
  }

  async ensure(options: TerminalOpenOptions = {}): Promise<TerminalEnsureResult> {
    if (!this.enabled) throw new TerminalError('terminal is disabled');
    try {
      const result = await this.request<TerminalEnsureResult>('ensure', {
        cols: options.cols,
        rows: options.rows,
        cwd: options.cwd ?? this.cwd,
      });
      this.markAvailable();
      return result;
    } catch (error) {
      this.noteFailure(error);
      throw error;
    }
  }

  async ensureHarness(spec: TerminalHarnessSpec): Promise<TerminalEnsureResult> {
    if (!this.enabled) throw new TerminalError('terminal is disabled');
    try {
      const result = await this.request<TerminalEnsureResult>('ensureHarness', { spec }, 5_000);
      this.markAvailable();
      return result;
    } catch (error) {
      this.noteFailure(error);
      throw error;
    }
  }

  async listHarness(key?: string): Promise<TerminalSessionInfo[]> {
    if (!this.enabled) return [];
    try {
      const result = await this.request<TerminalSessionInfo[]>('listHarness', { key });
      this.markAvailable();
      return result;
    } catch (error) {
      this.noteFailure(error);
      throw error;
    }
  }

  async stopHarness(key: string): Promise<boolean> {
    if (!this.enabled) return false;
    try {
      // Ctrl-C, SIGTERM, SIGKILL and the final close can take several seconds.
      const result = await this.request<boolean>('stopHarness', { key }, 6_000);
      this.markAvailable();
      return result;
    } catch (error) {
      this.noteFailure(error);
      throw error;
    }
  }

  async close(id: string): Promise<boolean> {
    if (!this.enabled) return false;
    try {
      const result = await this.request<boolean>('close', { sessionId: id });
      this.markAvailable();
      return result;
    } catch (error) {
      this.noteFailure(error);
      throw error;
    }
  }

  async closeIfUnattached(id: string): Promise<'closed' | 'attached' | 'missing'> {
    if (!this.enabled) return 'missing';
    try {
      const result = await this.request<'closed' | 'attached' | 'missing'>('closeIfUnattached', {
        sessionId: id,
      });
      this.markAvailable();
      return result;
    } catch (error) {
      this.noteFailure(error);
      throw error;
    }
  }

  async attach(
    id: string,
    listener: (event: TerminalStreamEvent) => void,
    options: TerminalOpenOptions = {},
  ): Promise<TerminalAttachment | null> {
    if (!this.enabled) throw new TerminalError('terminal is disabled');
    if (this.disposed) {
      throw new TerminalUnavailableError('terminal daemon client is closed');
    }

    const requestId = randomUUID();
    const helloId = `${requestId}:hello`;
    const socket = net.createConnection({ path: this.socketPath });
    this.sockets.add(socket);
    let ended = false;

    return await new Promise<TerminalAttachment | null>((resolve, reject) => {
      let ready = false;
      let settled = false;

      const finish = (action: () => void): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        action();
      };

      const detach = (): void => {
        ended = true;
        this.sockets.delete(socket);
        socket.destroy();
      };

      const deliver = (event: TerminalStreamEvent): void => {
        try {
          listener(event);
        } catch {
          // The browser connection is gone; the daemon keeps the shell.
        }
      };

      const timer = setTimeout(() => {
        finish(() => {
          detach();
          const error = new TerminalUnavailableError(
            `terminal daemon did not attach within ${this.timeoutMs}ms`,
          );
          this.noteFailure(error);
          reject(error);
        });
      }, this.timeoutMs);

      const decoder = createFrameDecoder(
        (message) => {
          if (!isResponse(message) && (typeof message !== 'object' || message === null)) {
            return;
          }

          if (isResponse(message)) {
            if (message.id === helloId) {
              if (!message.ok) {
                finish(() => {
                  detach();
                  reject(responseError(message.error));
                });
              } else if (
                message.protocol !== undefined &&
                message.protocol !== TERMINAL_PROTOCOL_VERSION
              ) {
                finish(() => {
                  detach();
                  reject(new TerminalUnavailableError('terminal daemon protocol mismatch'));
                });
              }
            }
            return;
          }

          const event = message as TerminalStreamEvent;
          if (event.t === 'ready') {
            if (!ready) {
              ready = true;
              finish(() => {
                this.markAvailable();
                resolve({
                  write: (data) => {
                    if (!ended && !socket.destroyed) {
                      socket.write(encodeFrame({ type: 'input', data } satisfies TerminalAttachmentFrame));
                    }
                  },
                  resize: (cols, rows) => {
                    if (!ended && !socket.destroyed) {
                      socket.write(encodeFrame({ type: 'resize', cols, rows } satisfies TerminalAttachmentFrame));
                    }
                  },
                  focus: (cols, rows) => {
                    if (!ended && !socket.destroyed) {
                      socket.write(encodeFrame({ type: 'focus', cols, rows } satisfies TerminalAttachmentFrame));
                    }
                  },
                  detach,
                });
              });
            }
            deliver(event);
            return;
          }

          if (event.t === 'error') {
            if (!ready) {
              finish(() => {
                detach();
                resolve(null);
              });
            } else {
              deliver(event);
            }
            return;
          }

          if (!ready) return;
          if (
            event.t === 'data' ||
            event.t === 'buffer' ||
            event.t === 'exit' ||
            event.t === 'closed'
          ) {
            deliver(event);
            if (event.t === 'closed') detach();
          }
        },
        (error) => {
          const unavailable = new TerminalUnavailableError(error.message);
          if (!settled) {
            finish(() => {
              detach();
              this.noteFailure(unavailable);
              reject(unavailable);
            });
            return;
          }
          deliver({ t: 'error', message: unavailable.message });
          detach();
        },
      );

      socket.on('connect', () => {
        socket.write(
          encodeFrame({ id: helloId, op: 'hello', protocol: TERMINAL_PROTOCOL_VERSION }),
        );
        socket.write(
          encodeFrame({
            id: requestId,
            op: 'attach',
            sessionId: id,
            cols: options.cols,
            rows: options.rows,
          }),
        );
      });
      socket.on('data', decoder);
      socket.on('error', (error) => {
        if (ended) return;
        const unavailable = new TerminalUnavailableError(error.message);
        if (!settled) {
          finish(() => {
            detach();
            this.noteFailure(unavailable);
            reject(unavailable);
          });
          return;
        }
        deliver({ t: 'error', message: unavailable.message });
        detach();
      });
      socket.on('close', () => {
        this.sockets.delete(socket);
        if (ended) return;
        if (!settled) {
          finish(() => {
            const unavailable = new TerminalUnavailableError(
              'terminal daemon closed the connection',
            );
            this.noteFailure(unavailable);
            reject(unavailable);
          });
          return;
        }
        if (!this.disposed) {
          deliver({ t: 'error', message: 'terminal daemon disconnected' });
        }
      });
    });
  }

  async dispose(): Promise<void> {
    this.disposed = true;
    for (const cancel of [...this.pendingRequests.values()]) cancel();
    for (const socket of [...this.sockets]) socket.destroy();
    this.sockets.clear();
    this.pendingRequests.clear();
  }

  private async request<T>(
    op: TerminalRequest['op'],
    payload: Record<string, unknown> = {},
    timeoutMs = this.timeoutMs,
  ): Promise<T> {
    if (this.disposed) {
      throw new TerminalUnavailableError('terminal daemon client is closed');
    }

    const id = randomUUID();
    const helloId = `${id}:hello`;
    const socket = net.createConnection({ path: this.socketPath });
    this.sockets.add(socket);

    return await new Promise<T>((resolve, reject) => {
      let done = false;

      const finish = (action: () => void): void => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        this.pendingRequests.delete(socket);
        this.sockets.delete(socket);
        socket.destroy();
        action();
      };

      const decoder = createFrameDecoder(
        (message) => {
          if (!isResponse(message)) return;
          if (message.id === helloId) {
            if (!message.ok) {
              finish(() => reject(responseError(message.error)));
            } else if (
              message.protocol !== undefined &&
              message.protocol !== TERMINAL_PROTOCOL_VERSION
            ) {
              finish(() =>
                reject(new TerminalUnavailableError('terminal daemon protocol mismatch')),
              );
            }
            return;
          }
          if (message.id !== id) return;
          if (message.ok) {
            finish(() => resolve(message.result as T));
          } else {
            finish(() => reject(responseError(message.error)));
          }
        },
        (error) => finish(() => reject(new TerminalUnavailableError(error.message))),
      );

      const timer = setTimeout(() => {
        finish(() =>
          reject(
            new TerminalUnavailableError(
              `terminal daemon did not respond within ${timeoutMs}ms`,
            ),
          ),
        );
      }, timeoutMs);
      this.pendingRequests.set(socket, () => {
        finish(() =>
          reject(new TerminalUnavailableError('terminal daemon client is closed')),
        );
      });

      socket.on('connect', () => {
        socket.write(
          encodeFrame({ id: helloId, op: 'hello', protocol: TERMINAL_PROTOCOL_VERSION }),
        );
        socket.write(encodeFrame({ id, op, ...payload }));
      });
      socket.on('data', decoder);
      socket.on('error', (error) => {
        finish(() => reject(new TerminalUnavailableError(error.message)));
      });
      socket.on('close', () => {
        finish(() => reject(new TerminalUnavailableError('terminal daemon closed the connection')));
      });
    });
  }

  private noteFailure(error: unknown): void {
    if (this.unavailableLogged) return;
    this.unavailableLogged = true;
    this.errors?.error('terminal.daemon', error);
  }

  private markAvailable(): void {
    this.unavailableLogged = false;
  }
}
