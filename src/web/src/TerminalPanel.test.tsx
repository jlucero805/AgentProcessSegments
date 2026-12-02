import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { TerminalPanel } from './TerminalPanel';
import { jsonResponse } from './test/fixtures';
import type { TerminalSessionInfo } from './types';

vi.mock('@xterm/xterm', () => ({
  Terminal: class {
    cols = 80;
    rows = 24;
    loadAddon(): void {}
    open(): void {}
    write(): void {}
    focus(): void {}
    dispose(): void {}
    onData(): { dispose: () => void } {
      return { dispose: () => {} };
    }
  },
}));

vi.mock('@xterm/addon-fit', () => ({
  FitAddon: class {
    fit(): void {}
  },
}));

class FakeWebSocket {
  static instances: FakeWebSocket[] = [];

  readyState = 1;
  onopen: (() => void) | null = null;
  onerror: (() => void) | null = null;
  onclose: ((event: { code: number }) => void) | null = null;
  onmessage: ((event: { data: string }) => void) | null = null;
  sent: string[] = [];

  constructor(readonly url: string) {
    FakeWebSocket.instances.push(this);
  }

  send(data: string): void {
    this.sent.push(data);
  }

  close(): void {
    this.readyState = 3;
  }

  open(): void {
    this.onopen?.();
  }

  message(value: unknown): void {
    this.onmessage?.({ data: JSON.stringify(value) });
  }

  drop(code: number): void {
    this.readyState = 3;
    this.onclose?.({ code });
  }
}

function session(id = 'session-1'): TerminalSessionInfo {
  return {
    id,
    pid: 1,
    shell: '/bin/bash',
    cwd: '/tmp',
    createdAt: 1,
    lastActivityAt: 1,
    attached: 1,
    alive: true,
    exitCode: null,
  };
}

function renderPanel(): ReturnType<typeof render> {
  return render(
    <TerminalPanel
      maximized={false}
      onToggleMaximize={() => {}}
      onClose={() => {}}
      onError={() => {}}
    />,
  );
}

async function flush(): Promise<void> {
  await act(async () => {
    await Promise.resolve();
  });
}

async function advance(ms: number): Promise<void> {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(ms);
  });
}

function current(): FakeWebSocket {
  const socket = FakeWebSocket.instances[FakeWebSocket.instances.length - 1];
  if (!socket) throw new Error('no websocket');
  return socket;
}

describe('TerminalPanel reconnect', () => {
  beforeEach(() => {
    FakeWebSocket.instances = [];
    vi.stubGlobal('WebSocket', FakeWebSocket);
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => jsonResponse([session()])),
    );
  });

  it('reconnects after a transient close with the first backoff delay', async () => {
    renderPanel();
    await waitFor(() => expect(FakeWebSocket.instances).toHaveLength(1));

    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    current().drop(1013);
    await flush();
    expect(FakeWebSocket.instances).toHaveLength(1);

    await advance(499);
    expect(FakeWebSocket.instances).toHaveLength(1);
    await advance(1);
    expect(FakeWebSocket.instances).toHaveLength(2);
  });

  it('resets the attempt count only after a ready frame', async () => {
    renderPanel();
    await waitFor(() => expect(FakeWebSocket.instances).toHaveLength(1));

    current().open();
    current().message({ t: 'ready', session: session() });
    await flush();

    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    current().drop(1006);
    await advance(500);
    expect(FakeWebSocket.instances).toHaveLength(2);

    // The second socket opened but never became ready, so the next delay backs off.
    current().open();
    current().drop(1006);
    await advance(500);
    expect(FakeWebSocket.instances).toHaveLength(2);
    await advance(500);
    expect(FakeWebSocket.instances).toHaveLength(3);
  });

  it('does not reconnect after a shell exit or explicit close', async () => {
    renderPanel();
    await waitFor(() => expect(FakeWebSocket.instances).toHaveLength(1));

    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    current().message({ t: 'exit', code: 0 });
    current().drop(1000);
    await advance(10_000);

    expect(FakeWebSocket.instances).toHaveLength(1);
  });

  it('does not reconnect when the session is gone', async () => {
    renderPanel();
    await waitFor(() => expect(FakeWebSocket.instances).toHaveLength(1));

    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    current().drop(1008);
    await advance(10_000);

    expect(FakeWebSocket.instances).toHaveLength(1);
  });

  it('cancels a pending reconnect when the panel unmounts', async () => {
    const view = renderPanel();
    await waitFor(() => expect(FakeWebSocket.instances).toHaveLength(1));

    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    current().drop(1006);
    view.unmount();
    await advance(10_000);

    expect(FakeWebSocket.instances).toHaveLength(1);
  });

  it('stops after five failed attempts and reconnects manually', async () => {
    renderPanel();
    await waitFor(() => expect(FakeWebSocket.instances).toHaveLength(1));
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });

    for (const delay of [500, 1_000, 2_000, 4_000, 8_000]) {
      current().drop(1006);
      await advance(delay);
    }
    expect(FakeWebSocket.instances).toHaveLength(6);

    current().drop(1006);
    await advance(10_000);
    expect(FakeWebSocket.instances).toHaveLength(6);
    expect(screen.getByText('closed')).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Reconnect' }));
    await flush();
    expect(FakeWebSocket.instances).toHaveLength(7);
  });
});
