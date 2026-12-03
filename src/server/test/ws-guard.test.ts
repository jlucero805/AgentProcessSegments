import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  MAX_SOCKET_BACKLOG_BYTES,
  createBoundedFrameQueue,
  createJsonSocketSender,
  startHeartbeat,
  type SocketLike,
} from '../src/http/websocket.js';

class FakeSocket implements SocketLike {
  readyState = 1;
  bufferedAmount = 0;
  sent: string[] = [];
  closes: Array<{ code?: number; reason?: string }> = [];
  terminated = 0;
  pings = 0;
  private readonly listeners = new Map<string, Set<() => void>>();

  send(data: string): void {
    this.sent.push(data);
  }

  close(code?: number, reason?: string): void {
    this.closes.push({ code, reason });
    this.readyState = 2;
  }

  terminate(): void {
    this.terminated += 1;
    this.readyState = 3;
  }

  ping(): void {
    this.pings += 1;
  }

  on(event: 'pong' | 'close', listener: () => void): this {
    const listeners = this.listeners.get(event) ?? new Set();
    listeners.add(listener);
    this.listeners.set(event, listeners);
    return this;
  }

  off(event: 'pong' | 'close', listener: () => void): this {
    this.listeners.get(event)?.delete(listener);
    return this;
  }

  emit(event: 'pong' | 'close'): void {
    for (const listener of this.listeners.get(event) ?? []) listener();
  }
}

afterEach(() => {
  vi.useRealTimers();
});

describe('createJsonSocketSender', () => {
  it('serializes and sends one frame while the queue is under the cap', () => {
    const socket = new FakeSocket();
    const onOverflow = vi.fn();
    const sender = createJsonSocketSender(socket, { onOverflow });

    sender.send({ t: 'data', data: 'hello' });

    expect(socket.sent).toEqual([JSON.stringify({ t: 'data', data: 'hello' })]);
    expect(socket.closes).toEqual([]);
    expect(onOverflow).not.toHaveBeenCalled();
    expect(sender.overflowed).toBe(false);
  });

  it('closes and stops sending when the next frame would exceed the backlog cap', () => {
    vi.useFakeTimers();
    const socket = new FakeSocket();
    socket.bufferedAmount = MAX_SOCKET_BACKLOG_BYTES;
    const onOverflow = vi.fn();
    const sender = createJsonSocketSender(socket, { onOverflow, graceMs: 5_000 });

    sender.send({ t: 'data', data: 'hello' });
    sender.send({ t: 'data', data: 'again' });

    expect(socket.sent).toEqual([]);
    expect(socket.closes).toEqual([
      { code: 1013, reason: 'terminal output backlog exceeded' },
    ]);
    expect(onOverflow).toHaveBeenCalledTimes(1);
    expect(sender.overflowed).toBe(true);

    expect(socket.terminated).toBe(0);
    vi.advanceTimersByTime(5_000);
    expect(socket.terminated).toBe(1);
  });

  it('treats a send throw as overflow and keeps it out of the PTY callback', () => {
    const socket = new FakeSocket();
    socket.send = () => {
      throw new Error('boom');
    };
    const onOverflow = vi.fn();
    const sender = createJsonSocketSender(socket, { onOverflow });

    expect(() => sender.send({ t: 'data', data: 'x' })).not.toThrow();
    expect(onOverflow).toHaveBeenCalledTimes(1);
    expect(socket.closes[0]?.code).toBe(1013);
  });

  it('stops immediately when the socket is not open', () => {
    const socket = new FakeSocket();
    socket.readyState = 3;
    const onOverflow = vi.fn();
    const sender = createJsonSocketSender(socket, { onOverflow });

    sender.send({ t: 'data', data: 'x' });

    expect(socket.sent).toEqual([]);
    expect(onOverflow).toHaveBeenCalledTimes(1);
    expect(sender.overflowed).toBe(true);
  });
});

describe('startHeartbeat', () => {
  it('pings each interval and terminates after a missed pong', () => {
    vi.useFakeTimers();
    const socket = new FakeSocket();
    const onDead = vi.fn();
    const heartbeat = startHeartbeat(socket, { intervalMs: 30_000, onDead });

    vi.advanceTimersByTime(30_000);
    expect(socket.pings).toBe(1);
    expect(onDead).not.toHaveBeenCalled();

    vi.advanceTimersByTime(30_000);
    expect(onDead).toHaveBeenCalledTimes(1);
    expect(socket.terminated).toBe(1);

    heartbeat.dispose();
    vi.advanceTimersByTime(60_000);
    expect(socket.pings).toBe(1);
  });

  it('stays alive when the peer answers with a pong', () => {
    vi.useFakeTimers();
    const socket = new FakeSocket();
    const onDead = vi.fn();
    const heartbeat = startHeartbeat(socket, { intervalMs: 1_000, onDead });

    vi.advanceTimersByTime(1_000);
    socket.emit('pong');
    vi.advanceTimersByTime(1_000);
    expect(socket.pings).toBe(2);
    expect(onDead).not.toHaveBeenCalled();

    heartbeat.dispose();
  });

  it('dies when ping throws', () => {
    vi.useFakeTimers();
    const socket = new FakeSocket();
    socket.ping = () => {
      throw new Error('closed');
    };
    const onDead = vi.fn();
    startHeartbeat(socket, { intervalMs: 1_000, onDead });

    vi.advanceTimersByTime(1_000);
    expect(onDead).toHaveBeenCalledTimes(1);
    expect(socket.terminated).toBe(1);
  });
});

describe('createBoundedFrameQueue', () => {
  it('drains queued frames in arrival order and resets its byte count', () => {
    const queue = createBoundedFrameQueue(16);

    expect(queue.push('first')).toBe(true);
    expect(queue.push('second')).toBe(true);
    expect(queue.bytes).toBe(11);
    expect(queue.drain()).toEqual(['first', 'second']);
    expect(queue.bytes).toBe(0);
    expect(queue.drain()).toEqual([]);
  });

  it('refuses a frame that would exceed the cap without dropping earlier frames', () => {
    const queue = createBoundedFrameQueue(4);

    expect(queue.push('abc')).toBe(true);
    expect(queue.push('de')).toBe(false);
    expect(queue.bytes).toBe(3);
    expect(queue.drain()).toEqual(['abc']);
  });

  it('clears queued frames', () => {
    const queue = createBoundedFrameQueue(16);

    expect(queue.push('one')).toBe(true);
    queue.clear();

    expect(queue.bytes).toBe(0);
    expect(queue.drain()).toEqual([]);
  });
});
