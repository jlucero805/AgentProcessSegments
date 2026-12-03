/**
 * Small WebSocket helpers shared by the terminal route. They are kept independent of
 * Fastify and of the `ws` types so the overflow policy can be tested with a fake
 * socket.
 */

/** Enough for one JSON-escaped 200 KB replay; a hard per-socket memory bound. */
export const MAX_SOCKET_BACKLOG_BYTES = 8 * 1024 * 1024;

/** `ws` rejects a larger inbound message with 1009 before the route sees it. */
export const MAX_TERMINAL_FRAME_BYTES = 1024 * 1024;

/** Largest decoded terminal input forwarded to a PTY; comfortably paste-sized. */
export const MAX_TERMINAL_INPUT_CHARS = 256 * 1024;

/** Frames held while the terminal attach handshake runs; a hard memory bound. */
export const MAX_PENDING_TERMINAL_FRAME_BYTES = 4 * 1024 * 1024;

const OPEN = 1;
const CLOSED = 3;
const TERMINATE_GRACE_MS = 5_000;
const HEARTBEAT_INTERVAL_MS = 30_000;

export interface SocketLike {
  readyState: number;
  bufferedAmount: number;
  send(data: string): void;
  close(code?: number, reason?: string): void;
  terminate(): void;
  ping(): void;
  on(event: 'pong' | 'close', listener: () => void): unknown;
  off?(event: 'pong' | 'close', listener: () => void): unknown;
}

export interface JsonSocketSenderOptions {
  maxBufferedBytes?: number;
  graceMs?: number;
  onOverflow: () => void;
}

export interface JsonSocketSender {
  readonly overflowed: boolean;
  send(value: unknown): void;
  dispose(): void;
}

/**
 * Serializes and sends JSON frames while keeping the socket's send queue bounded.
 * Once the queue would exceed the cap the socket is closed with 1013 and, after a
 * short grace period, terminated so a stalled client cannot hold the queued bytes.
 */
export function createJsonSocketSender(
  socket: SocketLike,
  options: JsonSocketSenderOptions,
): JsonSocketSender {
  const maxBufferedBytes = options.maxBufferedBytes ?? MAX_SOCKET_BACKLOG_BYTES;
  const graceMs = options.graceMs ?? TERMINATE_GRACE_MS;
  let done = false;
  let forcing = false;
  let grace: ReturnType<typeof setTimeout> | null = null;

  const overflow = (): void => {
    if (done) return;
    done = true;
    forcing = true;
    try {
      socket.close(1013, 'terminal output backlog exceeded');
    } catch {
      // The peer may already be gone.
    }
    grace = setTimeout(() => {
      grace = null;
      if (socket.readyState !== CLOSED) {
        try {
          socket.terminate();
        } catch {
          // Already terminated.
        }
      }
    }, graceMs);
    grace.unref?.();
    try {
      options.onOverflow();
    } catch {
      // Cleanup must not throw into the PTY callback.
    }
  };

  return {
    get overflowed(): boolean {
      return done;
    },

    send(value: unknown): void {
      if (done) return;
      if (socket.readyState !== OPEN) {
        overflow();
        return;
      }

      let frame: string;
      try {
        const serialized = JSON.stringify(value);
        if (typeof serialized !== 'string') {
          overflow();
          return;
        }
        frame = serialized;
      } catch {
        overflow();
        return;
      }

      if (socket.bufferedAmount + Buffer.byteLength(frame) > maxBufferedBytes) {
        overflow();
        return;
      }

      try {
        socket.send(frame);
      } catch {
        overflow();
      }
    },

    dispose(): void {
      done = true;
      if (!forcing && grace !== null) {
        clearTimeout(grace);
        grace = null;
      }
    },
  };
}

export interface BoundedFrameQueue {
  /** Bytes currently queued. */
  readonly bytes: number;
  /** Enqueue a client frame; false when it would exceed the queue's cap. */
  push(frame: string): boolean;
  /** Remove and return every queued frame in arrival order. */
  drain(): string[];
  /** Drop every queued frame. */
  clear(): void;
}

/**
 * Holds inbound terminal frames while `terminal.attach` is still resolving. The
 * route drains it in arrival order once the attachment exists, so early input and
 * resize frames are not lost; the byte cap keeps a slow attach from growing memory
 * without limit.
 */
export function createBoundedFrameQueue(
  maxBytes = MAX_PENDING_TERMINAL_FRAME_BYTES,
): BoundedFrameQueue {
  const frames: string[] = [];
  let queuedBytes = 0;

  return {
    get bytes(): number {
      return queuedBytes;
    },

    push(frame: string): boolean {
      const bytes = Buffer.byteLength(frame);
      if (queuedBytes + bytes > maxBytes) return false;
      frames.push(frame);
      queuedBytes += bytes;
      return true;
    },

    drain(): string[] {
      const drained = frames.splice(0);
      queuedBytes = 0;
      return drained;
    },

    clear(): void {
      frames.length = 0;
      queuedBytes = 0;
    },
  };
}

export interface Heartbeat {
  dispose(): void;
}

/**
 * Protocol-level ping/pong liveness. The browser answers pings automatically; a
 * half-open connection misses a pong and is terminated on the next interval.
 */
export function startHeartbeat(
  socket: SocketLike,
  options: { intervalMs?: number; onDead: () => void },
): Heartbeat {
  const intervalMs = options.intervalMs ?? HEARTBEAT_INTERVAL_MS;
  let alive = true;
  let dead = false;

  const onPong = (): void => {
    alive = true;
  };

  const clear = (): void => {
    clearInterval(timer);
    socket.off?.('pong', onPong);
  };

  const die = (): void => {
    if (dead) return;
    dead = true;
    clear();
    try {
      options.onDead();
    } catch {
      // Cleanup is best-effort.
    }
    try {
      socket.terminate();
    } catch {
      // Already terminated.
    }
  };

  const timer = setInterval(() => {
    if (dead) return;
    if (!alive) {
      die();
      return;
    }
    alive = false;
    try {
      socket.ping();
    } catch {
      die();
    }
  }, intervalMs);
  timer.unref?.();
  socket.on('pong', onPong);

  return {
    dispose(): void {
      if (dead) return;
      dead = true;
      clear();
    },
  };
}
