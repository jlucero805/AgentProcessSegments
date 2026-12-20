import { act, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  TERMINAL_SESSIONS_SYNC_KEY,
  TerminalPanel,
  TerminalUnavailable,
} from './TerminalPanel';
import { MONO_FONT_SIZE, MONO_FONT_STACK, MONO_LINE_HEIGHT } from './fonts';
import {
  TERMINAL_INPUT_TOO_LARGE_CODE,
  TERMINAL_INPUT_TOO_LARGE_MESSAGE,
} from './terminalConnection';
import { readTerminalLayout, updateTerminalLayout } from './terminalLayout';
import { TERMINAL_SYNC_INTERVAL_MS } from './terminalSync';
import { jsonResponse } from './test/fixtures';
import { waitForUi } from './test/waitFor';
import type { TerminalSessionInfo, TerminalStatus } from './types';

const xtermMock = vi.hoisted(() => ({
  terminals: [] as Array<{
    writes: string[];
    resets: number;
    options: Record<string, unknown>;
    type: (data: string) => void;
  }>,
}));

const fitMock = vi.hoisted(() => ({ calls: 0 }));

vi.mock('@xterm/xterm', () => ({
  Terminal: class {
    cols = 80;
    rows = 24;
    writes: string[] = [];
    resets = 0;
    options: Record<string, unknown>;
    dataHandler: ((data: string) => void) | null = null;

    constructor(options: Record<string, unknown> = {}) {
      this.options = options;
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
    fit(): void {
      fitMock.calls += 1;
    }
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
  calls: Array<{ url: string; method: string; signal: AbortSignal | null | undefined }>;
}

function rejectOnAbort<T>(
  result: T | Promise<T>,
  signal: AbortSignal | null | undefined,
): Promise<T> {
  if (!signal) return Promise.resolve(result);
  return new Promise<T>((resolve, reject) => {
    let settled = false;
    const cleanup = () => signal.removeEventListener('abort', abort);
    const abort = () => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(new DOMException('Aborted', 'AbortError'));
    };
    if (signal.aborted) {
      abort();
      return;
    }
    signal.addEventListener('abort', abort, { once: true });
    Promise.resolve(result).then(
      (value) => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve(value);
      },
      (error: unknown) => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(error);
      },
    );
  });
}

function stubFetch(
  handlers: {
    ensure?: () => Response | Promise<Response>;
    create?: () => Response | Promise<Response>;
    remove?: (url: string) => Response | Promise<Response>;
    list?: () => Response | Promise<Response>;
  },
  options: { abortable?: boolean } = {},
): FakeFetch {
  const calls: FakeFetch['calls'] = [];
  const abortable = options.abortable ?? true;
  vi.stubGlobal(
    'fetch',
    vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = init?.method ?? 'GET';
      const signal = init?.signal;
      calls.push({ url, method, signal });
      let result: Response | Promise<Response>;
      try {
        if (url === '/api/terminals/ensure' && method === 'POST') {
          result = handlers.ensure
            ? handlers.ensure()
            : ensureResponse([session('created', 10)], true);
        } else if (url === '/api/terminals' && method === 'GET') {
          result = handlers.list ? handlers.list() : jsonResponse([session()]);
        } else if (url === '/api/terminals' && method === 'POST') {
          result = handlers.create ? handlers.create() : jsonResponse(session('created', 10));
        } else if (url.startsWith('/api/terminals/') && method === 'DELETE') {
          result = handlers.remove
            ? handlers.remove(url)
            : new Response(null, { status: 204 });
        } else {
          result = jsonResponse([]);
        }
      } catch (error) {
        result = Promise.reject(error);
      }
      return abortable ? rejectOnAbort(result, signal) : Promise.resolve(result);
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

// Flush queued microtasks (fetch/Response continuations and React work) without
// yielding to a macrotask. This is a barrier for a faked clock, not a readiness
// wait: it stays deterministic when a case fakes setInterval/setTimeout, where
// `waitForUi` would advance the fake clock by its retry interval and could fire
// an extra poll or reconnect timer. Use it only after an explicit `advance(...)`
// or to prove that nothing more happened; gate real-timer DOM assertions on
// `waitForUi`/`expectTab*` instead.
async function flush(): Promise<void> {
  await act(async () => {
    await Promise.resolve();
  });
}

// The toolbar `+` exists while the initial ensure is still pending, but it is
// disabled until `loading` clears. Clicking it before then is a no-op, so wait
// for an actionable button (the colon suffix excludes the body "New terminal").
async function newTerminalButton(): Promise<HTMLElement> {
  return waitForUi(() => {
    const button = screen.getByRole('button', { name: /^New terminal:/ });
    expect(button).toBeEnabled();
    return button;
  });
}

// Wait on the rendered tab strip rather than on a fetch/WebSocket/callback proxy:
// a recorded request does not mean React committed the resulting state.
async function expectTab(title: string): Promise<void> {
  await waitForUi(() => expect(screen.getByTitle(title)).toBeInTheDocument());
}

async function expectNoTab(title: string): Promise<void> {
  await waitForUi(() => expect(screen.queryByTitle(title)).not.toBeInTheDocument());
}

async function expectTabCount(count: number): Promise<void> {
  await waitForUi(() =>
    expect(screen.getAllByRole('button', { name: /^Close terminal \d+$/ })).toHaveLength(count),
  );
}

async function advance(ms: number): Promise<void> {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(ms);
  });
}

async function remoteSessionsChanged(): Promise<void> {
  await act(async () => {
    window.dispatchEvent(
      new StorageEvent('storage', {
        key: TERMINAL_SESSIONS_SYNC_KEY,
        newValue: `remote-${Date.now()}`,
      }),
    );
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
  fitMock.calls = 0;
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

  it('creates xterm with the bundled mono stack and publishes the fitted size', async () => {
    renderPanel();

    await waitForUi(() => expect(xtermMock.terminals).toHaveLength(1));
    const term = xtermMock.terminals[0];
    expect(term.options).toMatchObject({
      cursorBlink: true,
      fontFamily: MONO_FONT_STACK,
      fontSize: MONO_FONT_SIZE,
      lineHeight: MONO_LINE_HEIGHT,
      fontWeight: '400',
      fontWeightBold: '700',
      scrollback: 5000,
      theme: {
        background: '#09090b',
        foreground: '#d4d4d8',
        cursor: '#a1a1aa',
        selectionBackground: '#3f3f46',
      },
    });
    expect(screen.getByTestId('terminal-body')).toHaveAttribute('data-cols', '80');
    expect(screen.getByTestId('terminal-body')).toHaveAttribute('data-rows', '24');
    await waitForUi(() => expect(fitMock.calls).toBeGreaterThan(1));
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

    await waitForUi(() =>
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

    await waitForUi(() =>
      expect(FakeWebSocket.urls.some((url) => url.includes('sessionId=live-old'))).toBe(true),
    );
    expect(FakeWebSocket.urls.some((url) => url.includes('sessionId=dead-new'))).toBe(false);
    await waitForUi(() => expect(readTerminalLayout().activeId).toBe('live-old'));
  });

  it('replaces a stale stored id with the one ensured session', async () => {
    updateTerminalLayout({ activeId: 'stale-id' });
    const { calls } = stubFetch({
      ensure: () => ensureResponse([session('replacement', 10)], true),
    });

    renderPanel();

    await waitForUi(() =>
      expect(FakeWebSocket.urls.some((url) => url.includes('sessionId=replacement'))).toBe(true),
    );
    expect(readTerminalLayout().activeId).toBe('replacement');
    expect(screen.queryByTitle('/bin/bash · /tmp · pid 10')).toBeInTheDocument();
    expect(screen.getAllByRole('button', { name: /^Close terminal \d+$/ })).toHaveLength(1);
    expect(calls.filter((call) => call.method === 'POST' && call.url === '/api/terminals')).toHaveLength(0);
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

    await waitForUi(() => expect(readTerminalLayout().activeId).toBe('session-2'));
  });

  it('opens through ensure without posting a bare create', async () => {
    const { calls } = stubFetch({});

    renderPanel();

    await waitForUi(() => expect(FakeWebSocket.urls.length).toBeGreaterThan(0));
    expect(
      calls.filter((call) => call.url === '/api/terminals/ensure' && call.method === 'POST'),
    ).toHaveLength(1);
    expect(calls.some((call) => call.url === '/api/terminals' && call.method === 'POST')).toBe(
      false,
    );
  });

  it('disables + while the initial ensure is pending and cannot create a second shell', async () => {
    let resolveEnsure!: (response: Response) => void;
    const pendingEnsure = new Promise<Response>((resolve) => {
      resolveEnsure = resolve;
    });
    const { calls } = stubFetch({ ensure: () => pendingEnsure });

    renderPanel();

    const add = await screen.findByRole('button', { name: /^New terminal:/ });
    expect(add).toBeDisabled();
    // aps-allow-new-terminal-race: the click must land on a disabled + to prove it is a no-op
    fireEvent.click(add);

    resolveEnsure(ensureResponse([session('shared', 1)], true));

    await waitForUi(() =>
      expect(FakeWebSocket.urls.some((url) => url.includes('sessionId=shared'))).toBe(true),
    );
    expect(
      calls.filter((call) => call.method === 'POST' && call.url === '/api/terminals'),
    ).toHaveLength(0);
    expect(screen.getAllByRole('button', { name: /^Close terminal \d+$/ })).toHaveLength(1);
  });

  it('coalesces rapid + clicks into one create request and one new tab', async () => {
    const existing = session('existing', 1, { cwd: '/tmp/existing' });
    const manual = session('manual', 20, { cwd: '/tmp/manual' });
    const { calls } = stubFetch({
      ensure: () => ensureResponse([existing]),
      create: () => jsonResponse(manual),
      list: () => jsonResponse([existing, manual]),
    });

    renderPanel();
    await waitForUi(() =>
      expect(screen.queryByText('Loading terminals…')).not.toBeInTheDocument(),
    );

    const add = await newTerminalButton();
    await act(async () => {
      add.click();
      add.click();
    });

    await waitForUi(() =>
      expect(screen.getByTitle('/bin/bash · /tmp/manual · pid 20')).toBeInTheDocument(),
    );
    expect(
      calls.filter((call) => call.method === 'POST' && call.url === '/api/terminals'),
    ).toHaveLength(1);
    expect(screen.getAllByRole('button', { name: /^Close terminal \d+$/ })).toHaveLength(2);
  });

  it('does not delete a session another tab created', async () => {
    const onError = vi.fn();
    const { calls } = stubFetch({ ensure: () => ensureResponse([session('shared', 2)]) });

    const view = renderPanel({ onError });
    await waitForUi(() =>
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
    await waitForUi(() =>
      expect(calls.some((call) => call.url === '/api/terminals/ensure')).toBe(true),
    );
    view.unmount();

    resolveEnsure(ensureResponse([session('orphan', 5)], true));

    await waitForUi(() =>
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
    await waitForUi(() =>
      expect(calls.some((call) => call.url === '/api/terminals/ensure')).toBe(true),
    );
    view.unmount();

    resolveEnsure(ensureResponse([session('shared', 5)], true));

    await waitForUi(() => expect(calls.some((call) => call.method === 'DELETE')).toBe(true));
    expect(onError).not.toHaveBeenCalled();
  });

  it('reports session changes after create and close', async () => {
    const onSessionsChanged = vi.fn();
    stubFetch({ ensure: () => ensureResponse([session('fresh', 4)], true) });

    renderPanel({ onSessionsChanged });

    await waitForUi(() => expect(onSessionsChanged).toHaveBeenCalled());
    fireEvent.click(await screen.findByRole('button', { name: 'Close terminal 1' }));
    await waitForUi(() => expect(onSessionsChanged).toHaveBeenCalledTimes(2));
  });

  it('hides Close exited when every session is alive', async () => {
    stubFetch({
      ensure: () => ensureResponse([session('live-a', 1), session('live-b', 2)]),
    });

    renderPanel();

    await screen.findByRole('button', { name: 'Close terminal 1' });
    expect(
      screen.queryByRole('button', { name: 'Close all exited terminals' }),
    ).not.toBeInTheDocument();
  });

  it('hides Close exited when the session list is empty', async () => {
    stubFetch({
      ensure: () => jsonResponse({ session: null, created: false, sessions: [] }),
    });

    renderPanel();

    await screen.findByText(/No terminal sessions/);
    expect(
      screen.queryByRole('button', { name: 'Close all exited terminals' }),
    ).not.toBeInTheDocument();
  });

  it('closes only exited sessions oldest first and announces once', async () => {
    const liveOld = session('live-old', 1, { cwd: '/tmp/live-old' });
    const liveNew = session('live-new', 2, { cwd: '/tmp/live-new' });
    const deadNew = session('dead-new', 4, { alive: false, cwd: '/tmp/dead-new' });
    const deadOld = session('dead-old', 3, { alive: false, cwd: '/tmp/dead-old' });
    const onSessionsChanged = vi.fn();
    const { calls } = stubFetch({
      ensure: () => ensureResponse([liveOld, liveNew, deadNew, deadOld]),
    });

    renderPanel({ onSessionsChanged });

    await waitForUi(() =>
      expect(FakeWebSocket.urls.some((url) => url.includes('sessionId=live-new'))).toBe(true),
    );
    const beforeSignal = window.localStorage.getItem(TERMINAL_SESSIONS_SYNC_KEY);
    onSessionsChanged.mockClear();

    const closeExited = await screen.findByRole('button', {
      name: 'Close all exited terminals',
    });
    expect(closeExited).toHaveAttribute(
      'title',
      'Close every exited terminal tab; running shells are left alone.',
    );
    fireEvent.click(closeExited);

    await waitForUi(() =>
      expect(calls.filter((call) => call.method === 'DELETE')).toHaveLength(2),
    );
    const deletes = calls.filter((call) => call.method === 'DELETE').map((call) => call.url);
    expect(deletes).toEqual(['/api/terminals/dead-old', '/api/terminals/dead-new']);
    expect(deletes.some((url) => url.includes('live'))).toBe(false);
    await waitForUi(() =>
      expect(
        screen.queryByRole('button', { name: 'Close all exited terminals' }),
      ).not.toBeInTheDocument(),
    );
    expect(screen.getAllByRole('button', { name: /^Close terminal \d+$/ })).toHaveLength(2);
    expect(onSessionsChanged).toHaveBeenCalledTimes(1);
    expect(window.localStorage.getItem(TERMINAL_SESSIONS_SYNC_KEY)).not.toBe(beforeSignal);
  });

  it('disables Close exited while the bulk close is running', async () => {
    const deadOld = session('dead-old', 1, { alive: false, cwd: '/tmp/dead-old' });
    const deadNew = session('dead-new', 2, { alive: false, cwd: '/tmp/dead-new' });
    const deletes: string[] = [];
    let releaseFirst!: (response: Response) => void;
    const firstDelete = new Promise<Response>((resolve) => {
      releaseFirst = resolve;
    });
    stubFetch({
      ensure: () => ensureResponse([deadOld, deadNew]),
      remove: (url) => {
        deletes.push(url);
        return url.includes('dead-old') ? firstDelete : new Response(null, { status: 204 });
      },
    });

    renderPanel();

    const closeExited = await screen.findByRole('button', {
      name: 'Close all exited terminals',
    });
    fireEvent.click(closeExited);

    await waitForUi(() => expect(closeExited).toBeDisabled());
    fireEvent.click(closeExited);
    expect(deletes).toHaveLength(1);

    await act(async () => {
      releaseFirst(new Response(null, { status: 204 }));
      await Promise.resolve();
    });

    await waitForUi(() =>
      expect(
        screen.queryByRole('button', { name: 'Close all exited terminals' }),
      ).not.toBeInTheDocument(),
    );
    expect(deletes).toEqual(['/api/terminals/dead-old', '/api/terminals/dead-new']);
  });

  it('moves the active tab from an exited session to a live session', async () => {
    updateTerminalLayout({ activeId: 'dead-active' });
    const live = session('live', 1, { cwd: '/tmp/live' });
    const dead = session('dead-active', 2, { alive: false, cwd: '/tmp/dead' });
    const { calls } = stubFetch({
      ensure: () => ensureResponse([live, dead]),
    });

    renderPanel();

    await waitForUi(() =>
      expect(
        FakeWebSocket.urls.some((url) => url.includes('sessionId=dead-active')),
      ).toBe(true),
    );
    fireEvent.click(await screen.findByRole('button', { name: 'Close all exited terminals' }));

    await waitForUi(() =>
      expect(FakeWebSocket.urls.some((url) => url.includes('sessionId=live'))).toBe(true),
    );
    await waitForUi(() => expect(readTerminalLayout().activeId).toBe('live'));
    expect(calls.filter((call) => call.method === 'DELETE')).toHaveLength(1);
    expect(calls.filter((call) => call.method === 'DELETE')[0]?.url).toBe(
      '/api/terminals/dead-active',
    );
  });

  it('shows the empty state and clears the stored id when every session was exited', async () => {
    const deadOld = session('dead-old', 1, { alive: false, cwd: '/tmp/dead-old' });
    const deadNew = session('dead-new', 2, { alive: false, cwd: '/tmp/dead-new' });
    const { calls } = stubFetch({
      ensure: () => ensureResponse([deadOld, deadNew]),
    });

    renderPanel();

    fireEvent.click(await screen.findByRole('button', { name: 'Close all exited terminals' }));

    await waitForUi(() => expect(screen.getByText(/No terminal sessions/)).toBeInTheDocument());
    expect(screen.getByRole('button', { name: 'New terminal' })).toBeInTheDocument();
    expect(readTerminalLayout().activeId).toBeNull();
    expect(calls.filter((call) => call.method === 'DELETE')).toHaveLength(2);
  });

  it('keeps closing after one exited delete fails and refreshes the list', async () => {
    const live = session('live', 1, { cwd: '/tmp/live' });
    const deadOld = session('dead-old', 2, { alive: false, cwd: '/tmp/dead-old' });
    const deadNew = session('dead-new', 3, { alive: false, cwd: '/tmp/dead-new' });
    const onError = vi.fn();
    const onSessionsChanged = vi.fn();
    const deletes: string[] = [];
    const { calls } = stubFetch({
      ensure: () => ensureResponse([live, deadOld, deadNew]),
      remove: (url) => {
        deletes.push(url);
        return url.includes('dead-old')
          ? jsonResponse({ error: 'boom' }, 500)
          : new Response(null, { status: 204 });
      },
      list: () => jsonResponse([live, deadOld]),
    });

    renderPanel({ onError, onSessionsChanged });

    await screen.findByRole('button', { name: 'Close all exited terminals' });
    onSessionsChanged.mockClear();
    fireEvent.click(screen.getByRole('button', { name: 'Close all exited terminals' }));

    await waitForUi(() => expect(onError).toHaveBeenCalledWith('boom'));
    // The failed bulk close refreshes the list; wait for that commit before
    // asserting the request log and notification count.
    await expectNoTab('/bin/bash · /tmp/dead-new · pid 3');
    await expectTab('/bin/bash · /tmp/dead-old · pid 2');
    expect(deletes).toEqual(['/api/terminals/dead-old', '/api/terminals/dead-new']);
    expect(
      calls.filter((call) => call.url === '/api/terminals' && call.method === 'GET'),
    ).toHaveLength(1);
    expect(onSessionsChanged).toHaveBeenCalledTimes(1);
    expect(screen.getByTitle('/bin/bash · /tmp/dead-old · pid 2')).toBeInTheDocument();
    expect(screen.queryByTitle('/bin/bash · /tmp/dead-new · pid 3')).not.toBeInTheDocument();
    expect(
      screen.getByRole('button', { name: 'Close all exited terminals' }),
    ).toBeInTheDocument();
  });

  it('treats a 404 while closing exited sessions as success', async () => {
    const live = session('live', 1, { cwd: '/tmp/live' });
    const deadOld = session('dead-old', 2, { alive: false, cwd: '/tmp/dead-old' });
    const deadNew = session('dead-new', 3, { alive: false, cwd: '/tmp/dead-new' });
    const onError = vi.fn();
    const { calls } = stubFetch({
      ensure: () => ensureResponse([live, deadOld, deadNew]),
      remove: (url) =>
        url.includes('dead-old')
          ? jsonResponse({ error: 'not_found' }, 404)
          : new Response(null, { status: 204 }),
    });

    renderPanel({ onError });

    fireEvent.click(await screen.findByRole('button', { name: 'Close all exited terminals' }));

    await waitForUi(() =>
      expect(
        screen.queryByRole('button', { name: 'Close all exited terminals' }),
      ).not.toBeInTheDocument(),
    );
    expect(calls.filter((call) => call.method === 'DELETE')).toHaveLength(2);
    expect(onError).not.toHaveBeenCalled();
    expect(screen.queryByTitle('/bin/bash · /tmp/dead-old · pid 2')).not.toBeInTheDocument();
    expect(screen.queryByTitle('/bin/bash · /tmp/dead-new · pid 3')).not.toBeInTheDocument();
  });

  it('removes an already-gone session and falls back to a live one', async () => {
    const onError = vi.fn();
    const { calls } = stubFetch({
      ensure: () =>
        ensureResponse([session('keep', 1, { cwd: '/tmp/keep' }), session('gone', 2)]),
      remove: () => new Response(JSON.stringify({ error: 'not_found' }), { status: 404 }),
    });

    renderPanel({ onError });
    await waitForUi(() =>
      expect(FakeWebSocket.urls.some((url) => url.includes('sessionId=gone'))).toBe(true),
    );

    fireEvent.click(screen.getByRole('button', { name: 'Close terminal 2' }));

    await waitForUi(() =>
      expect(screen.queryByTitle('/bin/bash · /tmp · pid 2')).not.toBeInTheDocument(),
    );
    expect(screen.getByTitle('/bin/bash · /tmp/keep · pid 1')).toBeInTheDocument();
    await waitForUi(() =>
      expect(FakeWebSocket.urls.some((url) => url.includes('sessionId=keep'))).toBe(true),
    );
    expect(readTerminalLayout().activeId).toBe('keep');
    expect(onError).not.toHaveBeenCalled();
    expect(
      calls.filter((call) => call.method === 'DELETE' && call.url === '/api/terminals/gone'),
    ).toHaveLength(1);
  });

  it('keeps the tab and reports a non-404 close failure', async () => {
    const onError = vi.fn();
    const { calls } = stubFetch({
      ensure: () => ensureResponse([session('only', 1)]),
      remove: () => new Response(JSON.stringify({ error: 'internal' }), { status: 500 }),
    });

    renderPanel({ onError });
    await waitForUi(() =>
      expect(FakeWebSocket.urls.some((url) => url.includes('sessionId=only'))).toBe(true),
    );

    fireEvent.click(screen.getByRole('button', { name: 'Close terminal 1' }));

    await waitForUi(() => expect(onError).toHaveBeenCalledWith('internal'));
    expect(screen.getByTitle('/bin/bash · /tmp · pid 1')).toBeInTheDocument();
    expect(readTerminalLayout().activeId).toBe('only');
    expect(calls.filter((call) => call.method === 'DELETE')).toHaveLength(1);
  });

  it('shows the empty state when the last session is already gone', async () => {
    const onError = vi.fn();
    stubFetch({
      ensure: () => ensureResponse([session('only', 1)]),
      remove: () => new Response(JSON.stringify({ error: 'not_found' }), { status: 404 }),
    });

    renderPanel({ onError });
    await waitForUi(() =>
      expect(FakeWebSocket.urls.some((url) => url.includes('sessionId=only'))).toBe(true),
    );

    fireEvent.click(screen.getByRole('button', { name: 'Close terminal 1' }));

    await waitForUi(() => expect(screen.getByText(/No terminal sessions/)).toBeInTheDocument());
    expect(readTerminalLayout().activeId).toBeNull();
    expect(onError).not.toHaveBeenCalled();
  });

  it('announces a 404 close exactly once', async () => {
    const onSessionsChanged = vi.fn();
    stubFetch({
      ensure: () => ensureResponse([session('keep', 1), session('gone', 2)]),
      remove: () => new Response(JSON.stringify({ error: 'not_found' }), { status: 404 }),
    });

    renderPanel({ onSessionsChanged });
    await waitForUi(() => expect(onSessionsChanged).toHaveBeenCalledTimes(1));

    fireEvent.click(screen.getByRole('button', { name: 'Close terminal 2' }));

    await waitForUi(() => expect(onSessionsChanged).toHaveBeenCalledTimes(2));
  });

  it('creates an explicit terminal through the create route', async () => {
    const manual = session('manual', 20, { cwd: '/tmp/manual' });
    const { calls } = stubFetch({
      create: () => jsonResponse(manual),
      list: () => jsonResponse([manual]),
    });

    renderPanel();
    await waitForUi(() => expect(screen.queryByText('Loading terminals…')).not.toBeInTheDocument());
    fireEvent.click(
      await screen.findByRole('button', {
        name: 'New terminal: up to 4 sessions; exited tabs are closed automatically when a slot is needed',
      }),
    );

    await waitForUi(() =>
      expect(
        calls.some((call) => call.url === '/api/terminals' && call.method === 'POST'),
      ).toBe(true),
    );
    await expectTab('/bin/bash · /tmp/manual · pid 20');
  });

  it('drops exited tabs evicted by a successful create', async () => {
    const liveA = session('live-a', 1, { cwd: '/tmp/live-a' });
    const liveB = session('live-b', 2, { cwd: '/tmp/live-b' });
    const deadOld = session('dead-old', 3, { alive: false, cwd: '/tmp/dead-old' });
    const deadNew = session('dead-new', 4, { alive: false, cwd: '/tmp/dead-new' });
    const manual = session('manual', 20, { cwd: '/tmp/manual' });
    const { calls } = stubFetch({
      ensure: () => ensureResponse([liveA, liveB, deadOld, deadNew]),
      create: () => jsonResponse(manual),
      list: () => jsonResponse([liveA, liveB, deadNew, manual]),
    });

    renderPanel();
    await waitForUi(() => expect(screen.queryByText('Loading terminals…')).not.toBeInTheDocument());
    fireEvent.click(
      await screen.findByRole('button', {
        name: 'New terminal: up to 4 sessions; exited tabs are closed automatically when a slot is needed',
      }),
    );

    // The created tab is visible immediately; the exited one disappears only
    // once the reconcile list lands, so wait on that DOM change before counting.
    await expectTab('/bin/bash · /tmp/manual · pid 20');
    await expectNoTab('/bin/bash · /tmp/dead-old · pid 3');
    await expectTabCount(4);
    expect(calls.some((call) => call.url === '/api/terminals' && call.method === 'GET')).toBe(
      true,
    );
    await waitForUi(() =>
      expect(FakeWebSocket.urls.some((url) => url.includes('sessionId=manual'))).toBe(true),
    );
  });

  it('keeps the created tab when the reconcile list fails', async () => {
    const onError = vi.fn();
    const existing = session('existing', 1, { cwd: '/tmp/existing' });
    const manual = session('manual', 20, { cwd: '/tmp/manual' });
    stubFetch({
      ensure: () => ensureResponse([existing]),
      create: () => jsonResponse(manual),
      list: () => jsonResponse({ error: 'list failed' }, 500),
    });

    renderPanel({ onError });
    await waitForUi(() => expect(screen.queryByText('Loading terminals…')).not.toBeInTheDocument());
    fireEvent.click(
      await screen.findByRole('button', {
        name: 'New terminal: up to 4 sessions; exited tabs are closed automatically when a slot is needed',
      }),
    );

    await expectTab('/bin/bash · /tmp/manual · pid 20');
    await expectTabCount(2);
    await waitForUi(() => expect(onError).toHaveBeenCalledWith('list failed'));
    await waitForUi(() =>
      expect(FakeWebSocket.urls.some((url) => url.includes('sessionId=manual'))).toBe(true),
    );
  });

  it('does not duplicate the created tab when the reconcile list already has it', async () => {
    const existing = session('existing', 1, { cwd: '/tmp/existing' });
    const manual = session('manual', 20, { cwd: '/tmp/manual' });
    stubFetch({
      ensure: () => ensureResponse([existing]),
      create: () => jsonResponse(manual),
      list: () => jsonResponse([existing, manual]),
    });

    renderPanel();
    await waitForUi(() => expect(screen.queryByText('Loading terminals…')).not.toBeInTheDocument());
    fireEvent.click(
      await screen.findByRole('button', {
        name: 'New terminal: up to 4 sessions; exited tabs are closed automatically when a slot is needed',
      }),
    );

    await expectTabCount(2);
    expect(screen.getAllByTitle('/bin/bash · /tmp/manual · pid 20')).toHaveLength(1);
  });

  it('falls back when the created session is gone at reconcile time', async () => {
    const liveOld = session('live-old', 1, { cwd: '/tmp/live-old' });
    const liveNew = session('live-new', 2, { cwd: '/tmp/live-new' });
    const manual = session('manual', 20, { cwd: '/tmp/manual' });
    const onSessionsChanged = vi.fn();
    const { calls } = stubFetch({
      ensure: () => ensureResponse([liveOld, liveNew]),
      create: () => jsonResponse(manual),
      list: () => jsonResponse([liveOld, liveNew]),
    });

    renderPanel({ onSessionsChanged });
    await waitForUi(() => expect(screen.queryByText('Loading terminals…')).not.toBeInTheDocument());
    await waitForUi(() => expect(onSessionsChanged).toHaveBeenCalledTimes(1));
    fireEvent.click(
      await screen.findByRole('button', {
        name: 'New terminal: up to 4 sessions; exited tabs are closed automatically when a slot is needed',
      }),
    );

    // The second notification is the reconcile that applied the fresh list; only
    // then is the created tab's absence meaningful.
    await waitForUi(() => expect(onSessionsChanged).toHaveBeenCalledTimes(2));
    expect(
      calls.some((call) => call.url === '/api/terminals' && call.method === 'GET'),
    ).toBe(true);
    expect(FakeWebSocket.urls.some((url) => url.includes('sessionId=manual'))).toBe(false);
    await expectNoTab('/bin/bash · /tmp/manual · pid 20');
    await expectTabCount(2);
  });

  it('notifies session changes once after create and reconcile', async () => {
    const onSessionsChanged = vi.fn();
    const existing = session('existing', 1, { cwd: '/tmp/existing' });
    const manual = session('manual', 20, { cwd: '/tmp/manual' });
    stubFetch({
      ensure: () => ensureResponse([existing]),
      create: () => jsonResponse(manual),
      list: () => jsonResponse([existing, manual]),
    });

    renderPanel({ onSessionsChanged });
    await waitForUi(() => expect(onSessionsChanged).toHaveBeenCalledTimes(1));

    fireEvent.click(await newTerminalButton());
    await waitForUi(() => expect(onSessionsChanged).toHaveBeenCalledTimes(2));
    await flush();
    expect(onSessionsChanged).toHaveBeenCalledTimes(2);
  });

  it('labels the new-terminal button with the cap and exited-tab eviction rule', async () => {
    stubFetch({
      ensure: () =>
        ensureResponse([session('live', 1), session('dead', 2, { alive: false })]),
    });

    renderPanel();
    const button = await screen.findByRole('button', {
      name: 'New terminal: up to 4 sessions; exited tabs are closed automatically when a slot is needed',
    });
    expect(button).toHaveAttribute(
      'title',
      'New terminal: up to 4 sessions; exited tabs are closed automatically when a slot is needed',
    );
  });

  it('labels the new-terminal button as full when all four sessions are live', async () => {
    stubFetch({
      ensure: () =>
        ensureResponse([
          session('live-1', 1),
          session('live-2', 2),
          session('live-3', 3),
          session('live-4', 4),
        ]),
    });

    renderPanel();
    const button = await screen.findByRole('button', {
      name: 'New terminal: all 4 terminal sessions are running; close one first',
    });
    expect(button).toHaveAttribute(
      'title',
      'New terminal: all 4 terminal sessions are running; close one first',
    );
  });

  it('reports the actionable cap error from a refused create', async () => {
    const message =
      'all 4 terminal sessions are running; close a terminal tab before opening another';
    const onError = vi.fn();
    stubFetch({
      ensure: () =>
        ensureResponse([
          session('live-1', 1),
          session('live-2', 2),
          session('live-3', 3),
          session('live-4', 4),
        ]),
      create: () => jsonResponse({ error: 'terminal', message }, 400),
    });

    renderPanel({ onError });
    fireEvent.click(await newTerminalButton());

    await waitForUi(() => expect(onError).toHaveBeenCalledWith(message));
  });
});

describe('TerminalPanel resize ownership', () => {
  it('claims ownership and resizes after attach confirms while focused', async () => {
    setVisibility('visible');
    setHasFocus(true);
    renderPanel();
    await waitForUi(() => expect(FakeWebSocket.instances).toHaveLength(1));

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
    await waitForUi(() => expect(FakeWebSocket.instances).toHaveLength(1));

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
    await waitForUi(() => expect(FakeWebSocket.instances).toHaveLength(1));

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
    await waitForUi(() => expect(FakeWebSocket.instances).toHaveLength(1));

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
    await waitForUi(() => expect(FakeWebSocket.instances).toHaveLength(1));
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
    await waitForUi(() => expect(FakeWebSocket.instances).toHaveLength(1));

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
    await waitForUi(() => expect(FakeWebSocket.instances).toHaveLength(1));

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

describe('TerminalPanel cross-tab sync', () => {
  it('refreshes the strip when another tab announces a change', async () => {
    const { calls } = stubFetch({
      ensure: () => ensureResponse([session('existing', 1, { cwd: '/tmp/one' })]),
      list: () =>
        jsonResponse([
          session('existing', 1, { cwd: '/tmp/one' }),
          session('remote', 2, { cwd: '/tmp/two' }),
        ]),
    });
    renderPanel();
    await waitForUi(() =>
      expect(FakeWebSocket.urls.some((url) => url.includes('sessionId=existing'))).toBe(true),
    );
    expect(screen.queryByTitle('/bin/bash · /tmp/two · pid 2')).not.toBeInTheDocument();

    await remoteSessionsChanged();

    await waitForUi(() =>
      expect(screen.getByTitle('/bin/bash · /tmp/two · pid 2')).toBeInTheDocument(),
    );
    expect(
      calls.filter((call) => call.url === '/api/terminals' && call.method === 'GET'),
    ).toHaveLength(1);
    expect(calls.some((call) => call.method === 'DELETE')).toBe(false);
    expect(
      calls.some((call) => call.url === '/api/terminals' && call.method === 'POST'),
    ).toBe(false);
  });

  it('falls back when the active session closes in another tab', async () => {
    updateTerminalLayout({ activeId: 'old' });
    stubFetch({
      ensure: () => ensureResponse([session('old', 1), session('new', 2)]),
      list: () => jsonResponse([session('new', 2)]),
    });
    renderPanel();
    await waitForUi(() =>
      expect(FakeWebSocket.urls.some((url) => url.includes('sessionId=old'))).toBe(true),
    );

    await remoteSessionsChanged();

    await waitForUi(() =>
      expect(FakeWebSocket.urls.some((url) => url.includes('sessionId=new'))).toBe(true),
    );
    expect(readTerminalLayout().activeId).toBe('new');
    expect(screen.queryByTitle('/bin/bash · /tmp · pid 1')).not.toBeInTheDocument();
  });

  it('shows the empty state and clears the stored id when the last session closes', async () => {
    const { calls } = stubFetch({
      ensure: () => ensureResponse([session('only', 1)], true),
      list: () => jsonResponse([]),
    });
    renderPanel();
    await waitForUi(() =>
      expect(FakeWebSocket.urls.some((url) => url.includes('sessionId=only'))).toBe(true),
    );

    await remoteSessionsChanged();

    await waitForUi(() => expect(screen.getByText(/No terminal sessions/)).toBeInTheDocument());
    expect(readTerminalLayout().activeId).toBeNull();
    expect(calls.some((call) => call.method === 'DELETE')).toBe(false);
    expect(
      calls.some((call) => call.url === '/api/terminals' && call.method === 'POST'),
    ).toBe(false);
  });

  it('announces the session list after ensure, create, and close', async () => {
    stubFetch({
      ensure: () => ensureResponse([session('initial', 1)], true),
      create: () => jsonResponse(session('manual', 20)),
      list: () => jsonResponse([session('initial', 1), session('manual', 20)]),
    });
    renderPanel();
    await waitForUi(() =>
      expect(window.localStorage.getItem(TERMINAL_SESSIONS_SYNC_KEY)).toBeTruthy(),
    );
    const afterEnsure = window.localStorage.getItem(TERMINAL_SESSIONS_SYNC_KEY);

    fireEvent.click(await newTerminalButton());
    await waitForUi(() =>
      expect(window.localStorage.getItem(TERMINAL_SESSIONS_SYNC_KEY)).not.toBe(afterEnsure),
    );
    const afterCreate = window.localStorage.getItem(TERMINAL_SESSIONS_SYNC_KEY);

    fireEvent.click(await screen.findByRole('button', { name: 'Close terminal 1' }));
    await waitForUi(() =>
      expect(window.localStorage.getItem(TERMINAL_SESSIONS_SYNC_KEY)).not.toBe(afterCreate),
    );
  });

  it('ignores unrelated storage keys', async () => {
    const { calls } = stubFetch({});
    renderPanel();
    await waitForUi(() => expect(FakeWebSocket.instances).toHaveLength(1));

    await act(async () => {
      window.dispatchEvent(new StorageEvent('storage', { key: 'other-key', newValue: 'x' }));
    });

    expect(
      calls.filter((call) => call.url === '/api/terminals' && call.method === 'GET'),
    ).toHaveLength(0);
  });

  it('ignores an older list response after a newer one applied', async () => {
    updateTerminalLayout({ activeId: 'old' });
    const resolvers: Array<(response: Response) => void> = [];
    stubFetch({
      ensure: () => ensureResponse([session('old', 1), session('keep', 2)]),
      list: () =>
        new Promise<Response>((resolve) => {
          resolvers.push(resolve);
        }),
    });
    renderPanel();
    await waitForUi(() =>
      expect(FakeWebSocket.urls.some((url) => url.includes('sessionId=old'))).toBe(true),
    );

    await act(async () => {
      window.dispatchEvent(
        new StorageEvent('storage', { key: TERMINAL_SESSIONS_SYNC_KEY, newValue: 'one' }),
      );
      window.dispatchEvent(
        new StorageEvent('storage', { key: TERMINAL_SESSIONS_SYNC_KEY, newValue: 'two' }),
      );
    });
    await waitForUi(() => expect(resolvers).toHaveLength(2));

    await act(async () => {
      resolvers[1]?.(jsonResponse([session('keep', 2)]));
      await Promise.resolve();
    });
    await waitForUi(() =>
      expect(FakeWebSocket.urls.some((url) => url.includes('sessionId=keep'))).toBe(true),
    );

    await act(async () => {
      resolvers[0]?.(jsonResponse([session('old', 1), session('keep', 2)]));
      await Promise.resolve();
    });

    expect(screen.queryByTitle('/bin/bash · /tmp · pid 1')).not.toBeInTheDocument();
    expect(screen.getByTitle('/bin/bash · /tmp · pid 2')).toBeInTheDocument();
  });

  it('aborts a superseded refresh and treats its AbortError silently', async () => {
    const onError = vi.fn();
    const one = session('one', 1, { cwd: '/tmp/one' });
    const two = session('two', 2, { cwd: '/tmp/two' });
    const pending: Array<{ resolve: (response: Response) => void }> = [];
    const { calls } = stubFetch({
      ensure: () => ensureResponse([one]),
      list: () =>
        new Promise<Response>((resolve) => {
          pending.push({ resolve });
        }),
    });
    renderPanel({ onError });
    await waitForUi(() => expect(FakeWebSocket.instances).toHaveLength(1));

    await act(async () => {
      current().message({ t: 'ready', session: one });
    });
    await waitForUi(() => expect(pending).toHaveLength(1));
    const listCalls = () =>
      calls.filter((call) => call.url === '/api/terminals' && call.method === 'GET');
    expect(listCalls()[0]?.signal?.aborted).toBe(false);

    await remoteSessionsChanged();
    await waitForUi(() => expect(pending).toHaveLength(2));
    expect(listCalls()[0]?.signal?.aborted).toBe(true);
    expect(listCalls()[1]?.signal?.aborted).toBe(false);
    await flush();
    expect(onError).not.toHaveBeenCalled();

    await act(async () => {
      pending[1]?.resolve(jsonResponse([one, two]));
      await Promise.resolve();
    });
    await expectTab('/bin/bash · /tmp/two · pid 2');
    expect(screen.getByTitle('/bin/bash · /tmp/one · pid 1')).toBeInTheDocument();
    expect(onError).not.toHaveBeenCalled();
  });

  it('ignores late abort-ignoring responses and reports only the newest refresh failure', async () => {
    const onError = vi.fn();
    const one = session('one', 1, { cwd: '/tmp/one' });
    const pending: Array<{
      resolve: (response: Response) => void;
      reject: (error: unknown) => void;
    }> = [];
    const { calls } = stubFetch(
      {
        ensure: () => ensureResponse([one]),
        list: () =>
          new Promise<Response>((resolve, reject) => {
            pending.push({ resolve, reject });
          }),
      },
      { abortable: false },
    );
    renderPanel({ onError });
    await waitForUi(() => expect(FakeWebSocket.instances).toHaveLength(1));

    await act(async () => {
      current().message({ t: 'ready', session: one });
    });
    await waitForUi(() => expect(pending).toHaveLength(1));
    await act(async () => {
      current().message({ t: 'ready', session: one });
    });
    await waitForUi(() => expect(pending).toHaveLength(2));
    await act(async () => {
      current().message({ t: 'ready', session: one });
    });
    await waitForUi(() => expect(pending).toHaveLength(3));

    const listCalls = () =>
      calls.filter((call) => call.url === '/api/terminals' && call.method === 'GET');
    expect(listCalls()[0]?.signal?.aborted).toBe(true);
    expect(listCalls()[1]?.signal?.aborted).toBe(true);
    expect(listCalls()[2]?.signal?.aborted).toBe(false);

    await act(async () => {
      pending[0]?.reject(new Error('stale failure'));
      await Promise.resolve();
    });
    expect(onError).not.toHaveBeenCalled();

    await act(async () => {
      pending[1]?.resolve(jsonResponse([session('old', 9)]));
      await Promise.resolve();
    });
    expect(screen.queryByTitle('/bin/bash · /tmp · pid 9')).not.toBeInTheDocument();

    await act(async () => {
      pending[2]?.reject(new Error('fresh failure'));
      await Promise.resolve();
    });
    await waitForUi(() => expect(onError).toHaveBeenCalledWith('fresh failure'));
    expect(onError).toHaveBeenCalledTimes(1);
    expect(screen.getByTitle('/bin/bash · /tmp/one · pid 1')).toBeInTheDocument();
  });

  it('keeps working when the sync write throws', async () => {
    const onError = vi.fn();
    stubFetch({
      ensure: () => ensureResponse([session('initial', 1)], true),
      create: () => jsonResponse(session('manual', 20)),
      list: () => jsonResponse([session('initial', 1), session('manual', 20)]),
    });
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new Error('quota');
    });
    renderPanel({ onError });
    await waitForUi(() => expect(FakeWebSocket.instances).toHaveLength(1));

    fireEvent.click(await newTerminalButton());

    await waitForUi(() =>
      expect(screen.getByTitle('/bin/bash · /tmp · pid 20')).toBeInTheDocument(),
    );
    expect(onError).not.toHaveBeenCalled();
  });
});

describe('TerminalPanel polling fallback', () => {
  function listCalls(calls: FakeFetch['calls']): number {
    return calls.filter((call) => call.url === '/api/terminals' && call.method === 'GET').length;
  }

  it('discovers a session created outside the storage signal', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    const one = session('one', 1, { cwd: '/tmp/one' });
    const two = session('two', 2, { cwd: '/tmp/two' });
    let list = [one];
    const onSessionsChanged = vi.fn();
    stubFetch({ ensure: () => ensureResponse([one]), list: () => jsonResponse(list) });

    renderPanel({ onSessionsChanged });
    await waitForUi(() =>
      expect(FakeWebSocket.urls.some((url) => url.includes('sessionId=one'))).toBe(true),
    );
    await waitForUi(() => expect(onSessionsChanged).toHaveBeenCalledTimes(1));

    list = [one, two];
    await advance(TERMINAL_SYNC_INTERVAL_MS);
    await flush();

    expect(screen.getByTitle('/bin/bash · /tmp/two · pid 2')).toBeInTheDocument();
    expect(FakeWebSocket.instances).toHaveLength(1);
    expect(onSessionsChanged).toHaveBeenCalledTimes(2);
  });

  it('marks a shell that exited outside the storage signal as exited', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    updateTerminalLayout({ activeId: 'one' });
    const one = session('one', 1, { cwd: '/tmp/one' });
    const two = session('two', 2, { cwd: '/tmp/two' });
    let list = [one, two];
    const onSessionsChanged = vi.fn();
    stubFetch({ ensure: () => ensureResponse(list), list: () => jsonResponse(list) });

    renderPanel({ onSessionsChanged });
    await waitForUi(() =>
      expect(FakeWebSocket.urls.some((url) => url.includes('sessionId=one'))).toBe(true),
    );
    await waitForUi(() => expect(onSessionsChanged).toHaveBeenCalledTimes(1));

    list = [one, session('two', 2, { cwd: '/tmp/two', alive: false })];
    await advance(TERMINAL_SYNC_INTERVAL_MS);

    await waitForUi(() => {
      const tab = screen.getByTitle('/bin/bash · /tmp/two · pid 2');
      expect(tab.querySelector('span')?.className).toContain('bg-zinc-600');
      expect(onSessionsChanged).toHaveBeenCalledTimes(2);
    });
  });

  it('falls back when the active session is removed outside the storage signal', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    updateTerminalLayout({ activeId: 'two' });
    const one = session('one', 1, { cwd: '/tmp/one' });
    const two = session('two', 2, { cwd: '/tmp/two' });
    let list = [one, two];
    const { calls } = stubFetch({
      ensure: () => ensureResponse(list),
      list: () => jsonResponse(list),
    });

    renderPanel();
    await waitForUi(() =>
      expect(FakeWebSocket.urls.some((url) => url.includes('sessionId=two'))).toBe(true),
    );

    list = [one];
    await advance(TERMINAL_SYNC_INTERVAL_MS);
    await flush();

    // Prove the fallback came from the poll, not from an unrelated refresh.
    expect(listCalls(calls)).toBe(1);
    await waitForUi(() => expect(readTerminalLayout().activeId).toBe('one'));
    expect(FakeWebSocket.urls.some((url) => url.includes('sessionId=one'))).toBe(true);
    expect(FakeWebSocket.instances).toHaveLength(2);
  });

  it('shows the empty state when the last session disappears outside the signal', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    const one = session('one', 1, { cwd: '/tmp/one' });
    let list = [one];
    stubFetch({ ensure: () => ensureResponse(list), list: () => jsonResponse(list) });

    renderPanel();
    await waitForUi(() => expect(FakeWebSocket.instances).toHaveLength(1));

    list = [];
    await advance(TERMINAL_SYNC_INTERVAL_MS);
    await flush();

    expect(screen.getByText(/No terminal sessions/)).toBeInTheDocument();
    expect(readTerminalLayout().activeId).toBeNull();
    expect(FakeWebSocket.instances[0]?.readyState).toBe(3);
  });

  it('keeps the strip and stays quiet when a background poll fails', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    const one = session('one', 1, { cwd: '/tmp/one' });
    const two = session('two', 2, { cwd: '/tmp/two' });
    let list = [one];
    let fail = true;
    const onError = vi.fn();
    stubFetch({
      ensure: () => ensureResponse([one]),
      list: () => (fail ? jsonResponse({ error: 'offline' }, 500) : jsonResponse(list)),
    });

    renderPanel({ onError });
    await waitForUi(() => expect(FakeWebSocket.instances).toHaveLength(1));

    await advance(TERMINAL_SYNC_INTERVAL_MS);
    await flush();

    expect(onError).not.toHaveBeenCalled();
    expect(screen.queryByTitle('/bin/bash · /tmp/two · pid 2')).not.toBeInTheDocument();

    fail = false;
    list = [one, two];
    await advance(TERMINAL_SYNC_INTERVAL_MS);
    await flush();

    expect(screen.getByTitle('/bin/bash · /tmp/two · pid 2')).toBeInTheDocument();
    expect(onError).not.toHaveBeenCalled();
  });

  it('pauses while hidden and reconciles immediately when visible or focused', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    const one = session('one', 1, { cwd: '/tmp/one' });
    const two = session('two', 2, { cwd: '/tmp/two' });
    const three = session('three', 3, { cwd: '/tmp/three' });
    let list = [one];
    const { calls } = stubFetch({
      ensure: () => ensureResponse([one]),
      list: () => jsonResponse(list),
    });

    renderPanel();
    await waitForUi(() => expect(FakeWebSocket.instances).toHaveLength(1));
    expect(listCalls(calls)).toBe(0);

    setVisibility('hidden');
    await advance(TERMINAL_SYNC_INTERVAL_MS);
    await flush();
    expect(listCalls(calls)).toBe(0);

    list = [one, two];
    setVisibility('visible');
    document.dispatchEvent(new Event('visibilitychange'));
    await flush();

    expect(listCalls(calls)).toBe(1);
    expect(screen.getByTitle('/bin/bash · /tmp/two · pid 2')).toBeInTheDocument();

    list = [one, two, three];
    window.dispatchEvent(new Event('focus'));
    await flush();

    expect(listCalls(calls)).toBe(2);
    expect(screen.getByTitle('/bin/bash · /tmp/three · pid 3')).toBeInTheDocument();
  });

  it('does not start a second background poll while one is outstanding', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    const one = session('one', 1, { cwd: '/tmp/one' });
    let resolveFirst!: (response: Response) => void;
    let calls = 0;
    stubFetch({
      ensure: () => ensureResponse([one]),
      list: () => {
        calls += 1;
        if (calls === 1) {
          return new Promise<Response>((resolve) => {
            resolveFirst = resolve;
          });
        }
        return jsonResponse([one]);
      },
    });

    renderPanel();
    await waitForUi(() => expect(FakeWebSocket.instances).toHaveLength(1));

    await advance(TERMINAL_SYNC_INTERVAL_MS);
    await advance(TERMINAL_SYNC_INTERVAL_MS * 3);
    expect(calls).toBe(1);

    resolveFirst(jsonResponse([one]));
    await flush();
    await advance(TERMINAL_SYNC_INTERVAL_MS);
    await flush();

    expect(calls).toBe(2);
  });

  it('notifies the sidebar only when a poll changes the list', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    const one = session('one', 1, { cwd: '/tmp/one' });
    const two = session('two', 2, { cwd: '/tmp/two' });
    let list = [one];
    const onSessionsChanged = vi.fn();
    stubFetch({ ensure: () => ensureResponse([one]), list: () => jsonResponse(list) });

    renderPanel({ onSessionsChanged });
    await waitForUi(() => expect(onSessionsChanged).toHaveBeenCalledTimes(1));

    await advance(TERMINAL_SYNC_INTERVAL_MS);
    await flush();
    expect(onSessionsChanged).toHaveBeenCalledTimes(1);

    list = [one, two];
    await advance(TERMINAL_SYNC_INTERVAL_MS);
    await flush();
    expect(onSessionsChanged).toHaveBeenCalledTimes(2);
  });

  it('aborts background polling on unmount and ignores a late response', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    const one = session('one', 1, { cwd: '/tmp/one' });
    const onError = vi.fn();
    const onSessionsChanged = vi.fn();
    const pending: Array<{ resolve: (response: Response) => void }> = [];
    const { calls } = stubFetch(
      {
        ensure: () => ensureResponse([one]),
        list: () =>
          new Promise<Response>((resolve) => {
            pending.push({ resolve });
          }),
      },
      { abortable: false },
    );
    const view = renderPanel({ onError, onSessionsChanged });
    await waitForUi(() => expect(FakeWebSocket.instances).toHaveLength(1));
    await waitForUi(() => expect(onSessionsChanged).toHaveBeenCalledTimes(1));

    await advance(TERMINAL_SYNC_INTERVAL_MS);
    await flush();
    await waitForUi(() => expect(pending).toHaveLength(1));
    const listCall = calls.find((call) => call.url === '/api/terminals' && call.method === 'GET');
    expect(listCall?.signal?.aborted).toBe(false);

    view.unmount();
    expect(listCall?.signal?.aborted).toBe(true);
    await act(async () => {
      pending[0]?.resolve(jsonResponse([one, session('late', 2)]));
      await Promise.resolve();
    });
    expect(onError).not.toHaveBeenCalled();
    expect(onSessionsChanged).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('stops polling after unmount', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    const one = session('one', 1, { cwd: '/tmp/one' });
    const { calls } = stubFetch({
      ensure: () => ensureResponse([one]),
      list: () => jsonResponse([one]),
    });

    const view = renderPanel();
    await waitForUi(() => expect(FakeWebSocket.instances).toHaveLength(1));
    const before = listCalls(calls);

    view.unmount();
    await advance(60_000);

    expect(listCalls(calls)).toBe(before);
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe('TerminalPanel missing session recovery', () => {
  const NOT_FOUND = { t: 'error', message: 'terminal session not found' };

  it('re-ensures once and attaches to the replacement session', async () => {
    const onError = vi.fn();
    let ensures = 0;
    const { calls } = stubFetch({
      ensure: () => {
        ensures += 1;
        return ensures === 1
          ? ensureResponse([session('shared', 2)])
          : ensureResponse([session('replacement', 3)]);
      },
    });

    renderPanel({ onError });
    await waitForUi(() =>
      expect(FakeWebSocket.urls.some((url) => url.includes('sessionId=shared'))).toBe(true),
    );

    current().message(NOT_FOUND);
    current().drop(1008);

    await waitForUi(() =>
      expect(
        FakeWebSocket.urls.some((url) => url.includes('sessionId=replacement')),
      ).toBe(true),
    );

    expect(ensures).toBe(2);
    expect(
      calls.filter((call) => call.url === '/api/terminals/ensure' && call.method === 'POST'),
    ).toHaveLength(2);
    expect(
      calls.some((call) => call.url === '/api/terminals' && call.method === 'POST'),
    ).toBe(false);
    expect(onError).not.toHaveBeenCalled();
    expect(xtermMock.terminals.flatMap((term) => term.writes).join('')).not.toContain(
      'terminal session not found',
    );
    await waitForUi(() => expect(readTerminalLayout().activeId).toBe('replacement'));
  });

  it('does not loop when the replacement session also disappears', async () => {
    let ensures = 0;
    stubFetch({
      ensure: () => {
        ensures += 1;
        return ensures === 1
          ? ensureResponse([session('shared', 2)])
          : ensureResponse([session('replacement', 3)]);
      },
      list: () => jsonResponse([]),
    });

    renderPanel();
    await waitForUi(() =>
      expect(FakeWebSocket.urls.some((url) => url.includes('sessionId=shared'))).toBe(true),
    );

    current().message(NOT_FOUND);
    current().drop(1008);
    await waitForUi(() =>
      expect(
        FakeWebSocket.urls.some((url) => url.includes('sessionId=replacement')),
      ).toBe(true),
    );
    expect(ensures).toBe(2);

    current().message(NOT_FOUND);
    current().drop(1008);
    await waitForUi(() => expect(screen.getByText('error')).toBeInTheDocument());

    expect(ensures).toBe(2);
    expect(FakeWebSocket.instances).toHaveLength(2);
    expect(xtermMock.terminals.flatMap((term) => term.writes).join('')).toContain(
      'terminal session not found',
    );
  });

  it('surfaces one error when a restored session cannot be recovered', async () => {
    updateTerminalLayout({ activeId: 'restored' });
    const onError = vi.fn();
    let ensures = 0;
    stubFetch({
      ensure: () => {
        ensures += 1;
        return ensures === 1
          ? ensureResponse([session('restored', 2)])
          : Promise.reject(new Error('offline'));
      },
      list: () => jsonResponse([]),
    });

    renderPanel({ onError });
    await waitForUi(() =>
      expect(FakeWebSocket.urls.some((url) => url.includes('sessionId=restored'))).toBe(true),
    );

    current().message(NOT_FOUND);
    current().drop(1008);

    await waitForUi(() => expect(onError).toHaveBeenCalledTimes(1));
    expect(onError).toHaveBeenCalledWith('offline');
    expect(ensures).toBe(2);
    expect(screen.getByText(/No terminal sessions/)).toBeInTheDocument();
    expect(readTerminalLayout().activeId).toBeNull();
    expect(FakeWebSocket.instances).toHaveLength(1);
  });

  it('conditionally deletes a session created by recovery after unmount', async () => {
    let ensures = 0;
    let resolveRecovery!: (response: Response) => void;
    const pendingRecovery = new Promise<Response>((resolve) => {
      resolveRecovery = resolve;
    });
    const { calls } = stubFetch({
      ensure: () => {
        ensures += 1;
        return ensures === 1
          ? ensureResponse([session('shared', 2)])
          : pendingRecovery;
      },
    });

    const view = renderPanel();
    await waitForUi(() =>
      expect(FakeWebSocket.urls.some((url) => url.includes('sessionId=shared'))).toBe(true),
    );

    current().message(NOT_FOUND);
    current().drop(1008);
    await waitForUi(() => expect(ensures).toBe(2));

    view.unmount();
    resolveRecovery(ensureResponse([session('replacement', 3)], true));

    await waitForUi(() =>
      expect(
        calls.some(
          (call) =>
            call.method === 'DELETE' &&
            call.url.includes('replacement') &&
            call.url.includes('onlyIfUnattached=1'),
        ),
      ).toBe(true),
    );
  });

  it('does not delete an adopted session when the panel unmounts first', async () => {
    let ensures = 0;
    let resolveRecovery!: (response: Response) => void;
    const pendingRecovery = new Promise<Response>((resolve) => {
      resolveRecovery = resolve;
    });
    const { calls } = stubFetch({
      ensure: () => {
        ensures += 1;
        return ensures === 1 ? ensureResponse([session('shared', 2)]) : pendingRecovery;
      },
    });

    const view = renderPanel();
    await waitForUi(() =>
      expect(FakeWebSocket.urls.some((url) => url.includes('sessionId=shared'))).toBe(true),
    );

    current().message(NOT_FOUND);
    current().drop(1008);
    await waitForUi(() => expect(ensures).toBe(2));

    view.unmount();
    resolveRecovery(ensureResponse([session('adopted', 3)], false));
    await flush();
    await flush();

    expect(calls.some((call) => call.method === 'DELETE')).toBe(false);
  });

  it('keeps a tab selected while recovery is pending', async () => {
    let ensures = 0;
    let resolveRecovery!: (response: Response) => void;
    const pendingRecovery = new Promise<Response>((resolve) => {
      resolveRecovery = resolve;
    });
    const onError = vi.fn();
    const { calls } = stubFetch({
      ensure: () => {
        ensures += 1;
        return ensures === 1
          ? ensureResponse([session('first', 2), session('other', 1, { cwd: '/tmp/other' })])
          : pendingRecovery;
      },
      remove: () => new Response(JSON.stringify({ error: 'attached' }), { status: 409 }),
    });

    renderPanel({ onError });
    await waitForUi(() =>
      expect(FakeWebSocket.urls.some((url) => url.includes('sessionId=first'))).toBe(true),
    );

    current().message(NOT_FOUND);
    current().drop(1008);
    await waitForUi(() => expect(ensures).toBe(2));

    fireEvent.click(screen.getByTitle('/bin/bash · /tmp/other · pid 1'));
    await waitForUi(() =>
      expect(FakeWebSocket.urls.some((url) => url.includes('sessionId=other'))).toBe(true),
    );

    resolveRecovery(ensureResponse([session('orphan', 5)], true));

    await waitForUi(() =>
      expect(
        calls.some(
          (call) =>
            call.method === 'DELETE' &&
            call.url.includes('orphan') &&
            call.url.includes('onlyIfUnattached=1'),
        ),
      ).toBe(true),
    );
    expect(FakeWebSocket.urls.some((url) => url.includes('sessionId=orphan'))).toBe(false);
    expect(readTerminalLayout().activeId).toBe('other');
    expect(onError).not.toHaveBeenCalled();
  });

  it('does not re-ensure for a non-missing session error', async () => {
    let ensures = 0;
    stubFetch({
      ensure: () => {
        ensures += 1;
        return ensureResponse([session()]);
      },
    });

    renderPanel();
    await waitForUi(() => expect(FakeWebSocket.instances).toHaveLength(1));

    current().message({ t: 'error', message: 'pty failed' });
    current().drop(1011);
    await flush();

    expect(ensures).toBe(1);
    expect(screen.getByText('error')).toBeInTheDocument();
  });
});

describe('TerminalPanel reconnect', () => {
  it('reconnects after a transient close with the first backoff delay', async () => {
    renderPanel();
    await waitForUi(() => expect(FakeWebSocket.instances).toHaveLength(1));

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
    await waitForUi(() => expect(FakeWebSocket.instances).toHaveLength(1));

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
    await waitForUi(() => expect(FakeWebSocket.instances).toHaveLength(1));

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
    await waitForUi(() => expect(FakeWebSocket.instances).toHaveLength(1));

    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    finish();
    await advance(60_000);

    expect(FakeWebSocket.instances).toHaveLength(1);
  });

  it.each([1008, 1011])('does not reconnect after close code %i', async (code) => {
    renderPanel();
    await waitForUi(() => expect(FakeWebSocket.instances).toHaveLength(1));

    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    if (code === 1011) current().message({ t: 'error', message: 'pty failed' });
    current().drop(code);
    await flush();
    await advance(60_000);

    expect(FakeWebSocket.instances).toHaveLength(1);
    expect(screen.getByText('error')).toBeInTheDocument();
  });

  it('surfaces an oversized paste, keeps the session, and waits for manual reconnect', async () => {
    renderPanel();
    await waitForUi(() => expect(FakeWebSocket.instances).toHaveLength(1));

    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    current().drop(TERMINAL_INPUT_TOO_LARGE_CODE);
    await flush();

    const term = xtermMock.terminals[0];
    const notices = (): string[] =>
      term?.writes.filter((line) => line.includes(TERMINAL_INPUT_TOO_LARGE_MESSAGE)) ?? [];

    expect(screen.getByText('error')).toBeInTheDocument();
    expect(notices()).toHaveLength(1);
    expect(screen.getByText('#1 tmp')).toBeInTheDocument();

    await advance(60_000);
    expect(FakeWebSocket.instances).toHaveLength(1);
    expect(notices()).toHaveLength(1);

    fireEvent.click(screen.getByRole('button', { name: 'Reconnect' }));
    await flush();
    expect(FakeWebSocket.instances).toHaveLength(2);
  });

  it('aborts an in-flight reconnect probe on unmount and ignores a late response', async () => {
    const one = session('one', 1, { cwd: '/tmp/one' });
    const pending: Array<{ resolve: (response: Response) => void }> = [];
    const { calls } = stubFetch(
      {
        ensure: () => ensureResponse([one]),
        list: () =>
          new Promise<Response>((resolve) => {
            pending.push({ resolve });
          }),
      },
      { abortable: false },
    );
    const view = renderPanel();
    await waitForUi(() => expect(FakeWebSocket.instances).toHaveLength(1));

    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    current().drop(1006);
    await advance(1_000);
    await flush();
    await waitForUi(() => expect(pending).toHaveLength(1));
    const listCall = calls.find((call) => call.url === '/api/terminals' && call.method === 'GET');
    expect(listCall?.signal?.aborted).toBe(false);

    view.unmount();
    expect(listCall?.signal?.aborted).toBe(true);
    await act(async () => {
      pending[0]?.resolve(jsonResponse([one]));
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(FakeWebSocket.instances).toHaveLength(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('cancels a pending reconnect when the panel unmounts', async () => {
    const view = renderPanel();
    await waitForUi(() => expect(FakeWebSocket.instances).toHaveLength(1));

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
    await waitForUi(() => expect(FakeWebSocket.instances).toHaveLength(1));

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
    await waitForUi(() => expect(FakeWebSocket.instances).toHaveLength(1));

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
    await waitForUi(() => expect(FakeWebSocket.instances).toHaveLength(1));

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
    await waitForUi(() => expect(FakeWebSocket.instances).toHaveLength(1));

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
    await waitForUi(() => expect(FakeWebSocket.instances).toHaveLength(1));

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
    await waitForUi(() => expect(FakeWebSocket.instances).toHaveLength(1));

    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    current().onerror?.();
    current().drop(1006);
    await advance(1_000);
    await flush();

    expect(xtermMock.terminals[0]?.writes.join('')).not.toContain('terminal connection failed');
  });

  it('keeps the combined copy for an older server without a reason and can be dismissed', () => {
    const onClose = vi.fn();
    render(<TerminalUnavailable onClose={onClose} />);

    expect(screen.getByTestId('terminal-unavailable')).toHaveTextContent(
      'Terminal unavailable — the server has terminals disabled or cannot reach the terminal daemon.',
    );
    fireEvent.click(screen.getByRole('button', { name: 'Dismiss terminal unavailable' }));

    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('names an unreachable or version-mismatched daemon', () => {
    render(<TerminalUnavailable reason="daemon-unavailable" onClose={() => {}} />);

    expect(screen.getByTestId('terminal-unavailable')).toHaveTextContent(
      'Terminal unavailable — the terminal daemon is unreachable or running an incompatible version. Check the agent-process-segments-terminal service, then reopen the terminal.',
    );
  });
});
