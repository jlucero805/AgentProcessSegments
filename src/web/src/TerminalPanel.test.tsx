import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { TerminalPanel, TerminalUnavailable } from './TerminalPanel';
import { readTerminalLayout, updateTerminalLayout } from './terminalLayout';
import { jsonResponse } from './test/fixtures';
import type { TerminalSessionInfo, TerminalStatus } from './types';

const xtermMock = vi.hoisted(() => ({
  terminals: [] as Array<{
    writes: string[];
    resets: number;
    type: (data: string) => void;
  }>,
}));

vi.mock('@xterm/xterm', () => ({
  Terminal: class {
    cols = 80;
    rows = 24;
    writes: string[] = [];
    resets = 0;
    dataHandler: ((data: string) => void) | null = null;

    constructor() {
      xtermMock.terminals.push(this);
    }

    loadAddon(): void {}
    open(): void {}
    write(data: string): void {
      this.writes.push(data);
    }
    reset(): void {
      this.resets += 1;
    }
    type(data: string): void {
      this.dataHandler?.(data);
    }
    focus(): void {}
    dispose(): void {}
    onData(handler: (data: string) => void): { dispose: () => void } {
      this.dataHandler = handler;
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
  static urls: string[] = [];

  readyState = 1;
  onopen: (() => void) | null = null;
  onerror: (() => void) | null = null;
  onclose: ((event: { code: number }) => void) | null = null;
  onmessage: ((event: { data: string }) => void) | null = null;
  sent: string[] = [];

  constructor(readonly url: string) {
    FakeWebSocket.instances.push(this);
    FakeWebSocket.urls.push(url);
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

function session(
  id = 'session-1',
  createdAt = 1,
  options: { alive?: boolean; cwd?: string } = {},
): TerminalSessionInfo {
  return {
    id,
    pid: createdAt,
    shell: '/bin/bash',
    cwd: options.cwd ?? '/tmp',
    createdAt,
    lastActivityAt: createdAt,
    attached: 0,
    alive: options.alive ?? true,
    exitCode: options.alive === false ? 0 : null,
  };
}

function ensureResponse(sessions: TerminalSessionInfo[], created = false): Response {
  return jsonResponse({
    session: sessions[sessions.length - 1],
    created,
    sessions,
  });
}

interface FakeFetch {
  calls: Array<{ url: string; method: string }>;
}

function stubFetch(handlers: {
  ensure?: () => Response | Promise<Response>;
  create?: () => Response | Promise<Response>;
  remove?: () => Response | Promise<Response>;
  list?: () => Response | Promise<Response>;
}): FakeFetch {
  const calls: FakeFetch['calls'] = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = init?.method ?? 'GET';
      calls.push({ url, method });
      if (url === '/api/terminals/ensure' && method === 'POST') {
        return handlers.ensure
          ? handlers.ensure()
          : ensureResponse([session('created', 10)], true);
      }
      if (url === '/api/terminals' && method === 'GET') {
        return handlers.list ? handlers.list() : jsonResponse([session()]);
      }
      if (url === '/api/terminals' && method === 'POST') {
        return handlers.create ? handlers.create() : jsonResponse(session('created', 10));
      }
      if (url.startsWith('/api/terminals/') && method === 'DELETE') {
        return handlers.remove ? handlers.remove() : new Response(null, { status: 204 });
      }
      return jsonResponse([]);
    }),
  );
  return { calls };
}

const DEFAULT_STATUS: TerminalStatus = {
  available: true,
  cwd: '/tmp/terminal',
  sessions: 0,
  alive: 0,
  exited: 0,
  persistent: true,
};

function renderPanel(
  props: {
    status?: TerminalStatus | null;
    onSessionsChanged?: () => void;
    onError?: (message: string) => void;
  } = {},
): ReturnType<typeof render> {
  return render(
    <TerminalPanel
      maximized={false}
      status={props.status === undefined ? DEFAULT_STATUS : props.status}
      onToggleMaximize={() => {}}
      onClose={() => {}}
      onError={props.onError ?? (() => {})}
      onSessionsChanged={props.onSessionsChanged}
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

function sentFrames(socket = current()): Array<Record<string, unknown>> {
  return socket.sent.map((value) => JSON.parse(value) as Record<string, unknown>);
}

function setVisibility(value: DocumentVisibilityState): void {
  Object.defineProperty(document, 'visibilityState', {
    configurable: true,
    get: () => value,
  });
}

function setHasFocus(value: boolean): void {
  Object.defineProperty(document, 'hasFocus', {
    configurable: true,
    value: () => value,
  });
}

afterEach(() => {
  Reflect.deleteProperty(document, 'visibilityState');
  Reflect.deleteProperty(document, 'hasFocus');
});

beforeEach(() => {
  xtermMock.terminals = [];
  FakeWebSocket.instances = [];
  FakeWebSocket.urls = [];
  window.localStorage.clear();
  setHasFocus(true);
  vi.stubGlobal('WebSocket', FakeWebSocket);
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url === '/api/terminals/ensure') return ensureResponse([session()], true);
      return jsonResponse([session()]);
    }),
  );
});

describe('TerminalPanel', () => {
  it('labels daemon-backed shells as persistent', () => {
    renderPanel();

    expect(screen.getByTestId('terminal-persistence')).toHaveTextContent(
      'Persistent — shells survive a brain restart',
    );
  });

  it('warns that in-process shells stop when the brain restarts', () => {
    renderPanel({ status: { ...DEFAULT_STATUS, persistent: false } });

    expect(screen.getByTestId('terminal-persistence')).toHaveTextContent(
      'In-process: shells stop when the brain restarts',
    );
  });

  it('treats a legacy status without persistence as in-process', () => {
    renderPanel({ status: { available: true, cwd: '/tmp/terminal', sessions: 0 } });

    expect(screen.getByTestId('terminal-persistence')).toHaveTextContent(
      'In-process: shells stop when the brain restarts',
    );
  });

  it('restores the stored active session when it still exists', async () => {
    updateTerminalLayout({ activeId: 'session-2' });
    stubFetch({
      ensure: () =>
        ensureResponse([session('session-1', 1), session('session-2', 2)]),
    });

    renderPanel();

    await waitFor(() =>
      expect(FakeWebSocket.urls.some((url) => url.includes('sessionId=session-2'))).toBe(true),
    );
  });

  it('falls back to the newest live session when the stored one is gone', async () => {
    updateTerminalLayout({ activeId: 'deleted' });
    stubFetch({
      ensure: () =>
        ensureResponse([
          session('live-old', 1),
          session('dead-new', 3, { alive: false }),
        ]),
    });

    renderPanel();

    await waitFor(() =>
      expect(FakeWebSocket.urls.some((url) => url.includes('sessionId=live-old'))).toBe(true),
    );
    expect(FakeWebSocket.urls.some((url) => url.includes('sessionId=dead-new'))).toBe(false);
    await waitFor(() => expect(readTerminalLayout().activeId).toBe('live-old'));
  });

  it('persists the tab the user selects', async () => {
    stubFetch({
      ensure: () =>
        ensureResponse([
          session('session-1', 1, { cwd: '/tmp/one' }),
          session('session-2', 2, { cwd: '/tmp/two' }),
        ]),
    });

    renderPanel();
    fireEvent.click(await screen.findByTitle('/bin/bash · /tmp/two · pid 2'));

    await waitFor(() => expect(readTerminalLayout().activeId).toBe('session-2'));
  });

  it('opens through ensure without posting a bare create', async () => {
    const { calls } = stubFetch({});

    renderPanel();

    await waitFor(() => expect(FakeWebSocket.urls.length).toBeGreaterThan(0));
    expect(
      calls.filter((call) => call.url === '/api/terminals/ensure' && call.method === 'POST'),
    ).toHaveLength(1);
    expect(calls.some((call) => call.url === '/api/terminals' && call.method === 'POST')).toBe(
      false,
    );
  });

  it('does not delete a session another tab created', async () => {
    const onError = vi.fn();
    const { calls } = stubFetch({ ensure: () => ensureResponse([session('shared', 2)]) });

    const view = renderPanel({ onError });
    await waitFor(() =>
      expect(FakeWebSocket.urls.some((url) => url.includes('sessionId=shared'))).toBe(true),
    );
    view.unmount();

    expect(calls.some((call) => call.method === 'DELETE')).toBe(false);
    expect(onError).not.toHaveBeenCalled();
  });

  it('closes a created session with the unattached guard while unmounting', async () => {
    let resolveEnsure!: (response: Response) => void;
    const pendingEnsure = new Promise<Response>((resolve) => {
      resolveEnsure = resolve;
    });
    const { calls } = stubFetch({ ensure: () => pendingEnsure });

    const view = renderPanel();
    await waitFor(() =>
      expect(calls.some((call) => call.url === '/api/terminals/ensure')).toBe(true),
    );
    view.unmount();

    resolveEnsure(ensureResponse([session('orphan', 5)], true));

    await waitFor(() =>
      expect(
        calls.some(
          (call) =>
            call.method === 'DELETE' &&
            call.url.includes('orphan') &&
            call.url.includes('onlyIfUnattached=1'),
        ),
      ).toBe(true),
    );
  });

  it('ignores an attached conflict when orphan cleanup loses the race', async () => {
    let resolveEnsure!: (response: Response) => void;
    const pendingEnsure = new Promise<Response>((resolve) => {
      resolveEnsure = resolve;
    });
    const onError = vi.fn();
    const { calls } = stubFetch({
      ensure: () => pendingEnsure,
      remove: () => new Response(JSON.stringify({ error: 'attached' }), { status: 409 }),
    });

    const view = renderPanel({ onError });
    await waitFor(() =>
      expect(calls.some((call) => call.url === '/api/terminals/ensure')).toBe(true),
    );
    view.unmount();

    resolveEnsure(ensureResponse([session('shared', 5)], true));

    await waitFor(() => expect(calls.some((call) => call.method === 'DELETE')).toBe(true));
    expect(onError).not.toHaveBeenCalled();
  });

  it('reports session changes after create and close', async () => {
    const onSessionsChanged = vi.fn();
    stubFetch({ ensure: () => ensureResponse([session('fresh', 4)], true) });

    renderPanel({ onSessionsChanged });

    await waitFor(() => expect(onSessionsChanged).toHaveBeenCalled());
    fireEvent.click(await screen.findByRole('button', { name: 'Close terminal 1' }));
    await waitFor(() => expect(onSessionsChanged).toHaveBeenCalledTimes(2));
  });

  it('creates an explicit terminal through the create route', async () => {
    const { calls } = stubFetch({ create: () => jsonResponse(session('manual', 20)) });

    renderPanel();
    fireEvent.click(await screen.findByRole('button', { name: 'New terminal' }));

    await waitFor(() =>
      expect(
        calls.some((call) => call.url === '/api/terminals' && call.method === 'POST'),
      ).toBe(true),
    );
  });
});

describe('TerminalPanel resize ownership', () => {
  it('claims ownership and resizes after attach confirms while focused', async () => {
    setVisibility('visible');
    setHasFocus(true);
    renderPanel();
    await waitFor(() => expect(FakeWebSocket.instances).toHaveLength(1));

    expect(current().url).toContain('cols=80');
    expect(current().url).toContain('rows=24');

    current().open();
    current().message({ t: 'ready', session: session() });
    expect(sentFrames()).toContainEqual({ type: 'focus', cols: 80, rows: 24 });

    fireEvent(window, new Event('resize'));
    expect(sentFrames()).toContainEqual({ type: 'resize', cols: 80, rows: 24 });
  });

  it('does not claim or resize while the tab is hidden, then claims when visible', async () => {
    setVisibility('hidden');
    setHasFocus(false);
    renderPanel();
    await waitFor(() => expect(FakeWebSocket.instances).toHaveLength(1));

    expect(current().url).not.toContain('cols=');
    expect(current().url).not.toContain('rows=');

    current().open();
    current().message({ t: 'ready', session: session() });
    fireEvent(window, new Event('resize'));
    fireEvent(document, new Event('visibilitychange'));
    expect(sentFrames()).toEqual([]);

    setVisibility('visible');
    setHasFocus(true);
    fireEvent(document, new Event('visibilitychange'));
    expect(sentFrames()).toContainEqual({ type: 'focus', cols: 80, rows: 24 });

    fireEvent(window, new Event('resize'));
    expect(sentFrames()).toContainEqual({ type: 'resize', cols: 80, rows: 24 });
  });

  it('does not claim or resize in a visible but unfocused window', async () => {
    setVisibility('visible');
    setHasFocus(false);
    renderPanel();
    await waitFor(() => expect(FakeWebSocket.instances).toHaveLength(1));

    expect(current().url).not.toContain('cols=');
    expect(current().url).not.toContain('rows=');

    current().open();
    current().message({ t: 'ready', session: session() });
    fireEvent(window, new Event('resize'));
    fireEvent(document, new Event('visibilitychange'));
    expect(sentFrames()).toEqual([]);

    setHasFocus(true);
    fireEvent(window, new Event('focus'));
    expect(sentFrames()).toEqual([{ type: 'focus', cols: 80, rows: 24 }]);

    fireEvent(window, new Event('resize'));
    expect(sentFrames()).toContainEqual({ type: 'resize', cols: 80, rows: 24 });
  });

  it('stops resizing after losing focus and reclaims on return', async () => {
    setVisibility('visible');
    setHasFocus(true);
    renderPanel();
    await waitFor(() => expect(FakeWebSocket.instances).toHaveLength(1));

    current().open();
    current().message({ t: 'ready', session: session() });
    current().sent.length = 0;

    setHasFocus(false);
    fireEvent(window, new Event('resize'));
    expect(sentFrames()).toEqual([]);

    setHasFocus(true);
    fireEvent(window, new Event('focus'));
    expect(sentFrames()).toEqual([{ type: 'focus', cols: 80, rows: 24 }]);
  });

  it('ignores ResizeObserver notifications while the window is unfocused', async () => {
    const observers: Array<() => void> = [];
    class CapturingResizeObserver {
      constructor(notify: () => void) {
        observers.push(notify);
      }
      observe(): void {}
      unobserve(): void {}
      disconnect(): void {}
    }
    vi.stubGlobal('ResizeObserver', CapturingResizeObserver);
    setVisibility('visible');
    setHasFocus(false);

    renderPanel();
    await waitFor(() => expect(FakeWebSocket.instances).toHaveLength(1));
    current().open();
    current().message({ t: 'ready', session: session() });
    expect(observers).toHaveLength(1);

    observers[0]();
    expect(sentFrames()).toEqual([]);

    setHasFocus(true);
    observers[0]();
    expect(sentFrames()).toContainEqual({ type: 'resize', cols: 80, rows: 24 });
  });

  it('claims ownership when the terminal body is clicked', async () => {
    setVisibility('visible');
    setHasFocus(true);
    renderPanel();
    await waitFor(() => expect(FakeWebSocket.instances).toHaveLength(1));

    current().open();
    current().message({ t: 'ready', session: session() });
    current().sent.length = 0;

    fireEvent.click(screen.getByTestId('terminal-body'));
    expect(sentFrames()).toEqual([{ type: 'focus', cols: 80, rows: 24 }]);
  });

  it('removes the focus and resize listeners on unmount', async () => {
    setVisibility('visible');
    setHasFocus(true);
    const view = renderPanel();
    await waitFor(() => expect(FakeWebSocket.instances).toHaveLength(1));

    const socket = current();
    socket.open();
    socket.message({ t: 'ready', session: session() });
    socket.sent.length = 0;

    view.unmount();
    fireEvent(window, new Event('focus'));
    fireEvent(window, new Event('resize'));
    fireEvent(document, new Event('visibilitychange'));

    expect(socket.sent).toEqual([]);
  });
});

describe('TerminalPanel reconnect', () => {
  it('reconnects after a transient close with the first backoff delay', async () => {
    renderPanel();
    await waitFor(() => expect(FakeWebSocket.instances).toHaveLength(1));

    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    current().drop(1006);
    await flush();
    expect(screen.getByText('reconnecting…')).toBeInTheDocument();

    await advance(999);
    expect(FakeWebSocket.instances).toHaveLength(1);
    await advance(1);
    await flush();
    expect(FakeWebSocket.instances).toHaveLength(2);

    current().message({ t: 'ready', session: session() });
    await flush();
    expect(screen.getByText('connected')).toBeInTheDocument();
    expect(xtermMock.terminals).toHaveLength(1);

    xtermMock.terminals[0]?.type('echo hi\n');
    expect(current().sent).toContain(JSON.stringify({ type: 'input', data: 'echo hi\n' }));
  });

  it('backs off 1 s, then 2 s, then 4 s while the socket never becomes ready', async () => {
    renderPanel();
    await waitFor(() => expect(FakeWebSocket.instances).toHaveLength(1));

    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });

    current().drop(1006);
    await advance(1_000);
    await flush();
    expect(FakeWebSocket.instances).toHaveLength(2);

    current().drop(1006);
    await advance(1_999);
    expect(FakeWebSocket.instances).toHaveLength(2);
    await advance(1);
    await flush();
    expect(FakeWebSocket.instances).toHaveLength(3);

    current().drop(1006);
    await advance(3_999);
    expect(FakeWebSocket.instances).toHaveLength(3);
    await advance(1);
    await flush();
    expect(FakeWebSocket.instances).toHaveLength(4);
  });

  it('resets the backoff only after a ready frame', async () => {
    renderPanel();
    await waitFor(() => expect(FakeWebSocket.instances).toHaveLength(1));

    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });

    current().message({ t: 'ready', session: session() });
    current().drop(1006);
    await advance(1_000);
    await flush();
    expect(FakeWebSocket.instances).toHaveLength(2);

    // The second socket opened but never became ready, so the next delay backs off.
    current().drop(1006);
    await advance(1_000);
    expect(FakeWebSocket.instances).toHaveLength(2);
    await advance(1_000);
    await flush();
    expect(FakeWebSocket.instances).toHaveLength(3);

    current().message({ t: 'ready', session: session() });
    current().drop(1006);
    await advance(1_000);
    await flush();
    expect(FakeWebSocket.instances).toHaveLength(4);
  });

  it.each<[string, () => void]>([
    [
      'a shell exit',
      () => {
        current().message({ t: 'exit', code: 0 });
        current().drop(1_000);
      },
    ],
    [
      'a closed frame',
      () => {
        current().message({ t: 'closed' });
        current().drop(1_000);
      },
    ],
    ['a normal close', () => current().drop(1_000)],
  ])('does not reconnect after %s', async (_name, finish) => {
    renderPanel();
    await waitFor(() => expect(FakeWebSocket.instances).toHaveLength(1));

    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    finish();
    await advance(60_000);

    expect(FakeWebSocket.instances).toHaveLength(1);
  });

  it.each([1008, 1011])('does not reconnect after close code %i', async (code) => {
    renderPanel();
    await waitFor(() => expect(FakeWebSocket.instances).toHaveLength(1));

    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    if (code === 1011) current().message({ t: 'error', message: 'pty failed' });
    current().drop(code);
    await flush();
    await advance(60_000);

    expect(FakeWebSocket.instances).toHaveLength(1);
    expect(screen.getByText('error')).toBeInTheDocument();
  });

  it('cancels a pending reconnect when the panel unmounts', async () => {
    const view = renderPanel();
    await waitFor(() => expect(FakeWebSocket.instances).toHaveLength(1));

    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    current().drop(1006);
    view.unmount();
    await advance(60_000);

    expect(FakeWebSocket.instances).toHaveLength(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('stops retrying when the session was deleted and falls back to the empty state', async () => {
    stubFetch({ list: () => jsonResponse([]) });

    renderPanel();
    await waitFor(() => expect(FakeWebSocket.instances).toHaveLength(1));

    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    current().drop(1006);
    await advance(1_000);
    await flush();
    await flush();

    expect(FakeWebSocket.instances).toHaveLength(1);
    expect(screen.getByText(/No terminal sessions/)).toBeInTheDocument();
  });

  it('stops retrying when the shell is no longer alive', async () => {
    stubFetch({
      ensure: () => ensureResponse([session('dead', 1)]),
      list: () => jsonResponse([session('dead', 1, { alive: false })]),
    });

    renderPanel();
    await waitFor(() => expect(FakeWebSocket.instances).toHaveLength(1));

    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    current().drop(1006);
    await advance(1_000);
    await flush();

    expect(FakeWebSocket.instances).toHaveLength(1);
    expect(screen.getByText('closed')).toBeInTheDocument();
    expect(screen.getByTitle('/bin/bash · /tmp · pid 1')).toBeInTheDocument();
  });

  it('keeps retrying while the brain probe is unreachable', async () => {
    const onError = vi.fn();
    let probes = 0;
    stubFetch({
      list: () => {
        probes += 1;
        if (probes === 1) return Promise.reject(new Error('offline'));
        return jsonResponse([session()]);
      },
    });

    renderPanel({ onError });
    await waitFor(() => expect(FakeWebSocket.instances).toHaveLength(1));

    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    current().drop(1006);
    await advance(1_000);
    await flush();
    expect(FakeWebSocket.instances).toHaveLength(1);

    await advance(2_000);
    await flush();
    expect(FakeWebSocket.instances).toHaveLength(2);
    expect(onError).not.toHaveBeenCalled();
    expect(probes).toBeGreaterThanOrEqual(2);
  });

  it('reuses the terminal and resets it before replaying the daemon buffer', async () => {
    renderPanel();
    await waitFor(() => expect(FakeWebSocket.instances).toHaveLength(1));

    current().message({ t: 'buffer', data: 'old output' });
    await flush();
    expect(xtermMock.terminals[0]?.writes).toContain('old output');

    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    current().drop(1006);
    await advance(1_000);
    await flush();
    expect(FakeWebSocket.instances).toHaveLength(2);
    expect(xtermMock.terminals).toHaveLength(1);

    current().message({ t: 'ready', session: session() });
    current().message({ t: 'buffer', data: 'replayed output' });
    await flush();

    expect(xtermMock.terminals[0]?.resets).toBe(1);
    expect(xtermMock.terminals[0]?.writes).toContain('replayed output');
  });

  it('reconnects immediately when the user clicks Reconnect during a pending retry', async () => {
    renderPanel();
    await waitFor(() => expect(FakeWebSocket.instances).toHaveLength(1));

    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    current().drop(1006);
    await flush();
    expect(FakeWebSocket.instances).toHaveLength(1);

    fireEvent.click(screen.getByRole('button', { name: 'Reconnect' }));
    await flush();
    expect(FakeWebSocket.instances).toHaveLength(2);
    expect(xtermMock.terminals).toHaveLength(1);

    await advance(60_000);
    expect(FakeWebSocket.instances).toHaveLength(2);
  });

  it('does not paint the red connection error for retryable attempts', async () => {
    renderPanel();
    await waitFor(() => expect(FakeWebSocket.instances).toHaveLength(1));

    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    current().onerror?.();
    current().drop(1006);
    await advance(1_000);
    await flush();

    expect(xtermMock.terminals[0]?.writes.join('')).not.toContain('terminal connection failed');
  });
});

describe('TerminalUnavailable', () => {
  it('explains the unavailable backend and can be dismissed', () => {
    const onClose = vi.fn();
    render(<TerminalUnavailable onClose={onClose} />);

    expect(screen.getByTestId('terminal-unavailable')).toHaveTextContent(
      'Terminal unavailable — the server has terminals disabled or cannot reach the terminal daemon.',
    );
    fireEvent.click(screen.getByRole('button', { name: 'Dismiss terminal unavailable' }));

    expect(onClose).toHaveBeenCalledTimes(1);
  });
});
