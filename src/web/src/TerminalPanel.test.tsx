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

interface FakeFetch {
  calls: Array<{ url: string; method: string }>;
}

function stubFetch(handlers: {
  list?: () => Response | Promise<Response>;
  create?: () => Response | Promise<Response>;
}): FakeFetch {
  const calls: FakeFetch['calls'] = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = init?.method ?? 'GET';
      calls.push({ url, method });
      if (url === '/api/terminals' && method === 'GET') {
        return handlers.list ? handlers.list() : jsonResponse([]);
      }
      if (url === '/api/terminals' && method === 'POST') {
        return handlers.create ? handlers.create() : jsonResponse(session('created', 10));
      }
      if (url.startsWith('/api/terminals/') && method === 'DELETE') {
        return new Response(null, { status: 204 });
      }
      return jsonResponse([]);
    }),
  );
  return { calls };
}

function renderPanel(props: { onSessionsChanged?: () => void } = {}) {
  return render(
    <TerminalPanel
      maximized={false}
      onToggleMaximize={() => {}}
      onClose={() => {}}
      onError={() => {}}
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
      list: () => jsonResponse([session('session-1', 1), session('session-2', 2)]),
    });

    renderPanel();

    await waitFor(() =>
      expect(FakeWebSocket.urls.some((url) => url.includes('sessionId=session-2'))).toBe(true),
    );
  });

  it('falls back to the newest live session when the stored one is gone', async () => {
    updateTerminalLayout({ activeId: 'deleted' });
    stubFetch({
      list: () =>
        jsonResponse([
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
      list: () =>
        jsonResponse([
          session('session-1', 1, { cwd: '/tmp/one' }),
          session('session-2', 2, { cwd: '/tmp/two' }),
        ]),
    });

    renderPanel();
    fireEvent.click(await screen.findByTitle('/bin/bash · /tmp/two · pid 2'));

    await waitFor(() => expect(readTerminalLayout().activeId).toBe('session-2'));
  });

  it('closes a session created while the panel was unmounting', async () => {
    let resolveCreate!: (response: Response) => void;
    const pendingCreate = new Promise<Response>((resolve) => {
      resolveCreate = resolve;
    });
    const { calls } = stubFetch({ list: () => jsonResponse([]), create: () => pendingCreate });

    const view = renderPanel();
    await waitFor(() => expect(calls.some((call) => call.method === 'POST')).toBe(true));
    view.unmount();

    resolveCreate(jsonResponse(session('orphan', 5)));

    await waitFor(() =>
      expect(
        calls.some((call) => call.method === 'DELETE' && call.url.includes('orphan')),
      ).toBe(true),
    );
  });

  it('reports session changes after create and close', async () => {
    const onSessionsChanged = vi.fn();
    stubFetch({ list: () => jsonResponse([]), create: () => jsonResponse(session('fresh', 4)) });

    renderPanel({ onSessionsChanged });

    await waitFor(() => expect(onSessionsChanged).toHaveBeenCalled());
    fireEvent.click(await screen.findByRole('button', { name: 'Close terminal 1' }));
    await waitFor(() => expect(onSessionsChanged).toHaveBeenCalledTimes(2));
  });
});
