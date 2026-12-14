import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import type { ReactNode } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { MONO_FONT_SIZE, MONO_FONT_STACK, MONO_LINE_HEIGHT } from './fonts';
import { RequestHarnessTerminal } from './RequestHarnessTerminal';
import { jsonResponse } from './test/fixtures';
import type { TranscriptMsg } from './types';

const xtermMock = vi.hoisted(() => ({
  terminals: [] as Array<{
    writes: string[];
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
    focus(): void {}
    dispose(): void {}
    onData(handler: (data: string) => void): { dispose: () => void } {
      this.dataHandler = handler;
      return { dispose: () => {} };
    }
    type(data: string): void {
      this.dataHandler?.(data);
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
  message(value: unknown): void {
    this.onmessage?.({ data: JSON.stringify(value) });
  }
}

function session(id = 'harness-1') {
  return {
    id,
    pid: 1,
    shell: 'opencode',
    cwd: '/tmp/request',
    createdAt: 1,
    lastActivityAt: 1,
    attached: 1,
    alive: true,
    exitCode: null,
    kind: 'harness',
  };
}

function ensureResponse(id = 'harness-1'): Response {
  return jsonResponse({ session: session(id), created: true, sessions: [session(id)] });
}

function statusResponse(overrides: Record<string, unknown> = {}): Response {
  return jsonResponse({
    available: true,
    owner: 'human',
    humanHeld: false,
    session: session(),
    agentStatus: 'idle',
    branch: null,
    ...overrides,
  });
}

function stubFetch(handler: (url: string, init?: RequestInit) => Response | undefined) {
  const calls: Array<{ url: string; method: string }> = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      calls.push({ url, method: init?.method ?? 'GET' });
      return handler(url, init) ?? jsonResponse({ error: 'not_found' }, 404);
    }),
  );
  return calls;
}

function renderPaneWith(props: {
  branch?: string | null;
  onBranch?: (branch: string | null) => void;
  onError?: (message: string) => void;
  fallback?: ReactNode;
}) {
  return render(
    <RequestHarnessTerminal
      requestId="req-1"
      harnessLabel="OpenCode"
      modelLabel="model-a"
      effortLabel=""
      branch={props.branch}
      onBranch={props.onBranch}
      onError={props.onError ?? (() => {})}
      fallback={props.fallback}
    />,
  );
}

function renderPane(fallback?: ReactNode, branch?: string | null) {
  return renderPaneWith({ branch, fallback });
}

function renderTranscriptPane(
  transcript: TranscriptMsg[],
  branch?: string | null,
  fallback?: ReactNode,
) {
  return render(
    <RequestHarnessTerminal
      requestId="req-1"
      harnessLabel="OpenCode"
      modelLabel="model-a"
      effortLabel=""
      branch={branch}
      onError={() => {}}
      transcript={transcript}
      fallback={fallback}
    />,
  );
}

function exitedEnsureResponse(id = 'harness-1'): Response {
  const exited = { ...session(id), alive: false, exitCode: 0 };
  return jsonResponse({ session: exited, created: true, sessions: [exited] });
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.useRealTimers();
  FakeWebSocket.instances = [];
  xtermMock.terminals = [];
  fitMock.calls = 0;
});

describe('RequestHarnessTerminal', () => {
  it('ensures, attaches, writes output, and sends typed input', async () => {
    vi.stubGlobal('WebSocket', FakeWebSocket);
    const calls = stubFetch((url) =>
      url.endsWith('/harness-terminal/ensure') ? ensureResponse() : undefined,
    );

    renderPane();

    await waitFor(() => expect(FakeWebSocket.instances).toHaveLength(1));
    expect(calls.some((call) => call.url.endsWith('/harness-terminal/ensure'))).toBe(true);
    expect(FakeWebSocket.instances[0]?.url).toContain('sessionId=harness-1');

    act(() => FakeWebSocket.instances[0]?.message({ t: 'ready', session: session() }));
    act(() => FakeWebSocket.instances[0]?.message({ t: 'data', data: 'hello' }));
    expect(xtermMock.terminals[0]?.writes).toContain('hello');
    expect(screen.getByTestId('request-terminal-status').className).toContain('emerald');

    act(() => xtermMock.terminals[0]?.type('ls'));
    expect(FakeWebSocket.instances[0]?.sent).toContain(
      JSON.stringify({ type: 'input', data: 'ls' }),
    );
  });

  it('shows the request branch instead of the worktree path and hides it in the transcript view', async () => {
    vi.stubGlobal('WebSocket', FakeWebSocket);
    stubFetch((url) =>
      url.endsWith('/harness-terminal/ensure') ? ensureResponse() : undefined,
    );

    renderTranscriptPane(
      [{ role: 'you', kind: 'text', text: 'Branch transcript line', ts: 1 }],
      'aps/req-1',
    );

    let context = screen.getByTestId('request-terminal-context');
    await waitFor(() => expect(context).toHaveTextContent('aps/req-1'));
    expect(context).not.toHaveTextContent('/tmp/request');
    expect(context).toHaveAttribute('title', 'aps/req-1');

    fireEvent.click(screen.getByRole('button', { name: 'Show structured transcript' }));
    expect(await screen.findByText('Branch transcript line')).toBeInTheDocument();
    expect(screen.queryByTestId('request-terminal-context')).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Show structured transcript' }));
    context = await screen.findByTestId('request-terminal-context');
    expect(context).toHaveTextContent('aps/req-1');
  });

  it('shows no location when the request has no branch', async () => {
    vi.stubGlobal('WebSocket', FakeWebSocket);
    stubFetch((url) =>
      url.endsWith('/harness-terminal/ensure') ? ensureResponse() : undefined,
    );

    const { rerender } = renderPane();
    await waitFor(() => expect(FakeWebSocket.instances).toHaveLength(1));
    let context = screen.getByTestId('request-terminal-context');
    expect(context.textContent).toBe('');
    expect(context).not.toHaveAttribute('title');

    for (const branch of [null, '', '   '] as const) {
      rerender(
        <RequestHarnessTerminal
          requestId="req-1"
          harnessLabel="OpenCode"
          modelLabel="model-a"
          effortLabel=""
          branch={branch}
          onError={() => {}}
        />,
      );
      context = screen.getByTestId('request-terminal-context');
      expect(context.textContent).toBe('');
      expect(context).not.toHaveAttribute('title');
      expect(context).not.toHaveTextContent('/tmp/request');
    }
  });

  it('reports the branch the first ensure stored without re-ensuring', async () => {
    vi.stubGlobal('WebSocket', FakeWebSocket);
    let ensures = 0;
    stubFetch((url) => {
      if (url.endsWith('/harness-terminal/ensure')) {
        ensures += 1;
        return ensureResponse();
      }
      if (url.endsWith('/harness-terminal')) return statusResponse({ branch: 'aps/req-1' });
      return undefined;
    });

    const onBranch = vi.fn();
    renderPaneWith({ branch: null, onBranch });

    await waitFor(() => expect(onBranch).toHaveBeenCalledWith('aps/req-1'));
    expect(ensures).toBe(1);
  });

  it('leaves the branch alone when the status request fails', async () => {
    vi.stubGlobal('WebSocket', FakeWebSocket);
    const onBranch = vi.fn();
    const onError = vi.fn();
    stubFetch((url) => {
      if (url.endsWith('/harness-terminal/ensure')) return ensureResponse();
      if (url.endsWith('/harness-terminal')) {
        return jsonResponse({ error: 'terminal_status_failed' }, 500);
      }
      return undefined;
    });

    renderPaneWith({ branch: null, onBranch, onError });

    expect(
      await screen.findByRole('button', { name: 'Close request terminal' }),
    ).toBeInTheDocument();
    expect(onBranch).not.toHaveBeenCalled();
    expect(onError).not.toHaveBeenCalled();
  });

  it('reports the branch from takeover and the busy poll', async () => {
    vi.useFakeTimers();
    vi.stubGlobal('WebSocket', FakeWebSocket);
    let ensures = 0;
    let polled: string | null = 'aps/idle';
    stubFetch((url) => {
      if (url.endsWith('/harness-terminal/ensure')) {
        ensures += 1;
        return ensures === 1
          ? jsonResponse({ error: 'session_busy', message: 'The master is working.' }, 409)
          : ensureResponse();
      }
      if (url.endsWith('/harness-terminal/takeover')) {
        return statusResponse({
          owner: 'master',
          agentStatus: 'working',
          humanHeld: true,
          branch: 'aps/taken',
        });
      }
      if (url.endsWith('/harness-terminal')) {
        return statusResponse({ owner: 'none', humanHeld: true, branch: polled });
      }
      return undefined;
    });

    const onBranch = vi.fn();
    renderPaneWith({ branch: null, onBranch });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });

    fireEvent.click(screen.getByRole('button', { name: 'Take over' }));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(onBranch).toHaveBeenCalledWith('aps/taken');

    polled = 'aps/polled';
    await act(async () => {
      await vi.advanceTimersByTimeAsync(2_000);
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(onBranch).toHaveBeenCalledWith('aps/polled');
  });

  it('reports the branch when the operator hands the terminal back', async () => {
    vi.stubGlobal('WebSocket', FakeWebSocket);
    stubFetch((url) => {
      if (url.endsWith('/harness-terminal/ensure')) return ensureResponse();
      if (url.endsWith('/harness-terminal/handback')) {
        return statusResponse({ owner: 'human', humanHeld: false, branch: 'aps/handed' });
      }
      if (url.endsWith('/harness-terminal')) {
        return statusResponse({ owner: 'human', humanHeld: true, branch: null });
      }
      return undefined;
    });

    const onBranch = vi.fn();
    renderPaneWith({ branch: null, onBranch });

    fireEvent.click(await screen.findByRole('button', { name: 'Hand to master' }));
    await waitFor(() => expect(onBranch).toHaveBeenCalledWith('aps/handed'));
  });

  it('reports the branch when an exit is classified', async () => {
    vi.stubGlobal('WebSocket', FakeWebSocket);
    let statuses = 0;
    stubFetch((url) => {
      if (url.endsWith('/harness-terminal/ensure')) return ensureResponse();
      if (url.endsWith('/harness-terminal')) {
        statuses += 1;
        // The post-ensure read lands before the worktree branch is stored; the
        // exit read is the one that carries it.
        return statusResponse({ branch: statuses === 1 ? null : 'aps/req-exit' });
      }
      return undefined;
    });

    const onBranch = vi.fn();
    renderPaneWith({ branch: null, onBranch });

    await waitFor(() => expect(FakeWebSocket.instances).toHaveLength(1));
    const socket = FakeWebSocket.instances[0]!;
    act(() => socket.message({ t: 'ready', session: session() }));
    act(() => socket.message({ t: 'exit', code: 0 }));

    await waitFor(() => expect(onBranch).toHaveBeenCalledWith('aps/req-exit'));
  });

  it('shows reconnecting instead of the branch while the socket retries', async () => {
    vi.stubGlobal('WebSocket', FakeWebSocket);
    stubFetch((url) =>
      url.endsWith('/harness-terminal/ensure') ? ensureResponse() : undefined,
    );

    renderPane(undefined, 'aps/req-1');
    await waitFor(() => expect(FakeWebSocket.instances).toHaveLength(1));
    const context = screen.getByTestId('request-terminal-context');
    await waitFor(() => expect(context).toHaveTextContent('aps/req-1'));

    act(() => FakeWebSocket.instances[0]?.onclose?.({ code: 1006 }));

    expect(context).toHaveTextContent('reconnecting…');
  });

  it('creates xterm with the bundled mono stack and publishes the fitted size', async () => {
    vi.stubGlobal('WebSocket', FakeWebSocket);
    stubFetch((url) =>
      url.endsWith('/harness-terminal/ensure') ? ensureResponse() : undefined,
    );

    renderPane();

    await waitFor(() => expect(xtermMock.terminals).toHaveLength(1));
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
    await waitFor(() => {
      const body = screen
        .getByTestId('request-harness-terminal')
        .querySelector('[data-cols]');
      expect(body).toHaveAttribute('data-cols', '80');
      expect(body).toHaveAttribute('data-rows', '24');
    });
    await waitFor(() => expect(fitMock.calls).toBeGreaterThan(1));
  });

  it('does not send resize frames after the harness exits', async () => {
    vi.spyOn(document, 'hasFocus').mockReturnValue(true);
    vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('visible');
    vi.stubGlobal('WebSocket', FakeWebSocket);
    stubFetch((url) =>
      url.endsWith('/harness-terminal/ensure') ? ensureResponse() : undefined,
    );

    renderPane();

    await waitFor(() => expect(FakeWebSocket.instances).toHaveLength(1));
    const socket = FakeWebSocket.instances[0];
    act(() => socket?.message({ t: 'ready', session: session() }));
    act(() => {
      socket!.message({ t: 'exit', code: 0 });
      socket!.sent.length = 0;
      fireEvent(window, new Event('resize'));
    });

    expect(socket?.sent).not.toContain(JSON.stringify({ type: 'resize', cols: 80, rows: 24 }));
  });

  it('shows the master-working notice, disables the terminal, and re-ensures when idle', async () => {
    vi.useFakeTimers();
    vi.stubGlobal('WebSocket', FakeWebSocket);
    let ensures = 0;
    const calls = stubFetch((url) => {
      if (url.endsWith('/harness-terminal/ensure')) {
        ensures += 1;
        return ensures === 1
          ? jsonResponse({ error: 'session_busy', message: 'The master is working.' }, 409)
          : ensureResponse();
      }
      if (url.endsWith('/harness-terminal/takeover')) {
        return jsonResponse({
          available: true,
          owner: 'master',
          humanHeld: true,
          session: null,
          agentStatus: 'working',
        });
      }
      if (url.endsWith('/harness-terminal')) {
        return jsonResponse({
          available: true,
          owner: 'none',
          humanHeld: false,
          session: null,
          agentStatus: 'idle',
        });
      }
      return undefined;
    });

    renderPane(<div data-testid="fallback-chat">live master transcript</div>, 'aps/req-1');
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(screen.getByText(/Master is working/i)).toBeInTheDocument();
    expect(screen.getByTestId('request-terminal-context')).toHaveTextContent('master working');
    expect(screen.getByTestId('fallback-chat')).toBeInTheDocument();
    expect(screen.queryByLabelText('Request terminal output')).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Take over' }));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(
      calls.some((call) => call.url.endsWith('/harness-terminal/takeover')),
    ).toBe(true);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(2_000);
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(ensures).toBe(2);
    expect(FakeWebSocket.instances.length).toBeGreaterThan(0);
  });

  it('shows Hand to master while the operator holds the lock', async () => {
    vi.stubGlobal('WebSocket', FakeWebSocket);
    const calls = stubFetch((url) => {
      if (url.endsWith('/harness-terminal/ensure')) return ensureResponse();
      if (url.endsWith('/harness-terminal/handback')) {
        return jsonResponse({
          available: true,
          owner: 'human',
          humanHeld: false,
          session: session(),
          agentStatus: 'idle',
        });
      }
      if (url.endsWith('/harness-terminal')) {
        return jsonResponse({
          available: true,
          owner: 'human',
          humanHeld: true,
          session: session(),
          agentStatus: 'idle',
        });
      }
      return undefined;
    });

    renderPane();
    await waitFor(() =>
      expect(screen.getByRole('button', { name: 'Hand to master' })).toBeInTheDocument(),
    );
    fireEvent.click(screen.getByRole('button', { name: 'Hand to master' }));
    await waitFor(() =>
      expect(calls.some((call) => call.url.endsWith('/harness-terminal/handback'))).toBe(true),
    );
    await waitFor(() =>
      expect(screen.queryByRole('button', { name: 'Hand to master' })).not.toBeInTheDocument(),
    );
  });

  it('shows an actionable notice and the legacy fallback when the daemon is unavailable', async () => {
    stubFetch((url) =>
      url.endsWith('/harness-terminal/ensure')
        ? jsonResponse({ error: 'terminal_unavailable', message: 'daemon down' }, 503)
        : undefined,
    );

    renderPane(<div data-testid="fallback-chat">legacy chat</div>);

    expect(await screen.findByText(/daemon down/i)).toBeInTheDocument();
    expect(screen.getByText('Retry terminal')).toBeInTheDocument();
    expect(screen.getByTestId('fallback-chat')).toBeInTheDocument();
    expect(screen.queryByLabelText('Request terminal output')).not.toBeInTheDocument();
  });

  it('re-ensures once when the attached session vanished', async () => {
    vi.stubGlobal('WebSocket', FakeWebSocket);
    let ensures = 0;
    stubFetch((url) => {
      if (url.endsWith('/harness-terminal/ensure')) {
        ensures += 1;
        return ensureResponse(ensures === 1 ? 'harness-1' : 'harness-2');
      }
      return undefined;
    });

    renderPane();
    await waitFor(() => expect(FakeWebSocket.instances).toHaveLength(1));
    act(() => FakeWebSocket.instances[0]?.message({ t: 'error', message: 'terminal session not found' }));
    await waitFor(() => expect(ensures).toBe(2));
    await waitFor(() => expect(FakeWebSocket.instances.length).toBeGreaterThan(1));
  });

  it('re-ensures when the harness/model/effort fingerprint changes', async () => {
    vi.stubGlobal('WebSocket', FakeWebSocket);
    let ensures = 0;
    stubFetch((url) => {
      if (url.endsWith('/harness-terminal/ensure')) {
        ensures += 1;
        return ensureResponse();
      }
      return undefined;
    });

    const onError = () => {};
    const { rerender } = render(
      <RequestHarnessTerminal
        requestId="req-1"
        harnessLabel="OpenCode"
        modelLabel="model-a"
        effortLabel=""
        branch="aps/req-1"
        onError={onError}
      />,
    );
    await waitFor(() => expect(ensures).toBe(1));
    rerender(
      <RequestHarnessTerminal
        requestId="req-1"
        harnessLabel="OpenCode"
        modelLabel="model-a"
        effortLabel=""
        branch="aps/req-2"
        onError={onError}
      />,
    );
    await waitFor(() =>
      expect(screen.getByTestId('request-terminal-context')).toHaveTextContent('aps/req-2'),
    );
    expect(ensures).toBe(1);
    rerender(
      <RequestHarnessTerminal
        requestId="req-1"
        harnessLabel="OpenCode"
        modelLabel="model-b"
        effortLabel=""
        branch="aps/req-2"
        onError={onError}
      />,
    );
    await waitFor(() => expect(ensures).toBe(2));
  });

  it('closes the terminal and offers reopen', async () => {
    vi.stubGlobal('WebSocket', FakeWebSocket);
    const calls = stubFetch((url, init) => {
      if (url.endsWith('/harness-terminal/ensure')) return ensureResponse();
      if (url.endsWith('/harness-terminal') && init?.method === 'DELETE') {
        return jsonResponse({ closed: true });
      }
      return undefined;
    });

    renderPane();
    await screen.findByRole('button', { name: 'Close request terminal' });
    fireEvent.click(screen.getByRole('button', { name: 'Close request terminal' }));

    expect(await screen.findByText(/Terminal closed/i)).toBeInTheDocument();
    expect(calls.some((call) => call.method === 'DELETE')).toBe(true);
    expect(screen.getByRole('button', { name: 'Reopen' })).toBeInTheDocument();
  });

  it('hides terminal lifecycle chrome while the transcript is open', async () => {
    vi.stubGlobal('WebSocket', FakeWebSocket);
    stubFetch((url) =>
      url.endsWith('/harness-terminal/ensure') ? exitedEnsureResponse() : undefined,
    );

    renderTranscriptPane([
      { role: 'you', kind: 'text', text: 'Hello from the transcript', ts: 1 },
    ]);

    const pane = await screen.findByTestId('request-harness-terminal');
    await waitFor(() => expect(pane).toHaveAttribute('data-phase', 'exited'));
    expect(pane).toHaveAttribute('data-view', 'terminal');
    expect(screen.getByTestId('request-terminal-status')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Close request terminal' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Reopen' })).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Show structured transcript' }));

    expect(await screen.findByText('Hello from the transcript')).toBeInTheDocument();
    expect(pane).toHaveAttribute('data-view', 'transcript');
    expect(screen.queryByTestId('request-terminal-status')).not.toBeInTheDocument();
    expect(
      screen.queryByRole('button', { name: 'Close request terminal' }),
    ).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Reopen' })).not.toBeInTheDocument();
    expect(
      screen.getByRole('button', { name: 'Maximize request terminal' }),
    ).toBeInTheDocument();
    expect(screen.getByText('OpenCode · model-a')).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Show structured transcript' }));

    expect(pane).toHaveAttribute('data-view', 'terminal');
    expect(screen.getByTestId('request-terminal-status')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Reopen' })).toBeInTheDocument();
  });

  it('hides the closed notice and Reopen while the transcript is open', async () => {
    vi.stubGlobal('WebSocket', FakeWebSocket);
    stubFetch((url, init) => {
      if (url.endsWith('/harness-terminal/ensure')) return ensureResponse();
      if (url.endsWith('/harness-terminal') && init?.method === 'DELETE') {
        return jsonResponse({ closed: true });
      }
      return undefined;
    });

    renderTranscriptPane([
      { role: 'you', kind: 'text', text: 'Closed transcript line', ts: 1 },
    ]);

    fireEvent.click(await screen.findByRole('button', { name: 'Close request terminal' }));
    expect(await screen.findByText(/Terminal closed/i)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Reopen' })).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Show structured transcript' }));

    expect(await screen.findByText('Closed transcript line')).toBeInTheDocument();
    expect(screen.queryByText(/Terminal closed/i)).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Reopen' })).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Show structured transcript' }));

    expect(screen.getByText(/Terminal closed/i)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Reopen' })).toBeInTheDocument();
  });

  it('hides the master-working banner and Take over while the transcript is open', async () => {
    vi.stubGlobal('WebSocket', FakeWebSocket);
    stubFetch((url) =>
      url.endsWith('/harness-terminal/ensure')
        ? jsonResponse({ error: 'session_busy', message: 'The master is working.' }, 409)
        : undefined,
    );

    renderTranscriptPane([
      { role: 'you', kind: 'text', text: 'Busy transcript line', ts: 1 },
    ]);

    expect(await screen.findByText(/Master is working/i)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Take over' })).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Show structured transcript' }));

    expect(await screen.findByText('Busy transcript line')).toBeInTheDocument();
    expect(screen.queryByText(/Master is working/i)).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Take over' })).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Show structured transcript' }));

    expect(screen.getByText(/Master is working/i)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Take over' })).toBeInTheDocument();
  });

  it('hides the unavailable banner and Retry terminal while the transcript is open', async () => {
    stubFetch((url) =>
      url.endsWith('/harness-terminal/ensure')
        ? jsonResponse({ error: 'terminal_unavailable', message: 'daemon down' }, 503)
        : undefined,
    );

    renderTranscriptPane([
      { role: 'you', kind: 'text', text: 'Unavailable transcript line', ts: 1 },
    ]);

    expect(await screen.findByText(/daemon down/i)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Retry terminal' })).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Show structured transcript' }));

    expect(await screen.findByText('Unavailable transcript line')).toBeInTheDocument();
    expect(screen.queryByText(/daemon down/i)).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Retry terminal' })).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Show structured transcript' }));

    expect(screen.getByText(/daemon down/i)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Retry terminal' })).toBeInTheDocument();
  });

  it('hides the fallback chat while the transcript is open and the master is busy', async () => {
    vi.stubGlobal('WebSocket', FakeWebSocket);
    stubFetch((url) =>
      url.endsWith('/harness-terminal/ensure')
        ? jsonResponse({ error: 'session_busy', message: 'The master is working.' }, 409)
        : undefined,
    );

    renderTranscriptPane(
      [{ role: 'you', kind: 'text', text: 'Busy fallback line', ts: 1 }],
      null,
      <div data-testid="fallback-chat">live master transcript</div>,
    );

    expect(await screen.findByText(/Master is working/i)).toBeInTheDocument();
    expect(screen.getByTestId('fallback-chat')).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Show structured transcript' }));

    expect(await screen.findByText('Busy fallback line')).toBeInTheDocument();
    expect(screen.queryByTestId('fallback-chat')).not.toBeInTheDocument();
    expect(screen.queryByText(/Master is working/i)).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Show structured transcript' }));

    expect(screen.getByText(/Master is working/i)).toBeInTheDocument();
    expect(screen.getByTestId('fallback-chat')).toBeInTheDocument();
  });

  it('hides the fallback chat while the transcript is open and the terminal is unavailable', async () => {
    stubFetch((url) =>
      url.endsWith('/harness-terminal/ensure')
        ? jsonResponse({ error: 'terminal_unavailable', message: 'daemon down' }, 503)
        : undefined,
    );

    renderTranscriptPane(
      [{ role: 'you', kind: 'text', text: 'Unavailable fallback line', ts: 1 }],
      null,
      <div data-testid="fallback-chat">legacy chat</div>,
    );

    expect(await screen.findByText(/daemon down/i)).toBeInTheDocument();
    expect(screen.getByTestId('fallback-chat')).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Show structured transcript' }));

    expect(await screen.findByText('Unavailable fallback line')).toBeInTheDocument();
    expect(screen.queryByTestId('fallback-chat')).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Show structured transcript' }));

    expect(screen.getByTestId('fallback-chat')).toBeInTheDocument();
  });
});
