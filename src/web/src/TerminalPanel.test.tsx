import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { TerminalPanel } from './TerminalPanel';
import { readTerminalLayout, updateTerminalLayout } from './terminalLayout';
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
  static urls: string[] = [];
  readyState = 1;
  onopen: (() => void) | null = null;
  onerror: (() => void) | null = null;
  onclose: (() => void) | null = null;
  onmessage: ((event: { data: string }) => void) | null = null;

  constructor(readonly url: string) {
    FakeWebSocket.urls.push(url);
  }

  send(): void {}
  close(): void {
    this.readyState = 3;
  }
}

function session(
  id: string,
  createdAt: number,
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

function renderPanel(
  props: { onSessionsChanged?: () => void; onError?: (message: string) => void } = {},
) {
  return render(
    <TerminalPanel
      maximized={false}
      onToggleMaximize={() => {}}
      onClose={() => {}}
      onError={props.onError ?? (() => {})}
      {...props}
    />,
  );
}

describe('TerminalPanel', () => {
  beforeEach(() => {
    FakeWebSocket.urls = [];
    window.localStorage.clear();
    vi.stubGlobal('WebSocket', FakeWebSocket);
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
