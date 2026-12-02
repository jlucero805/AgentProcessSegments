import { act, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ClarifyChat } from './ClarifyChat';
import { jsonResponse } from './test/fixtures';
import type { TranscriptMsg } from './types';

const ASYNC_TIMEOUT_MS = 10_000;
const CASE_TIMEOUT_MS = 30_000;
const WORKING_BANNER = /Agent is working…/;
const encoder = new TextEncoder();

function controllableStream() {
  let controller!: ReadableStreamDefaultController<Uint8Array>;
  const stream = new ReadableStream<Uint8Array>({
    start(streamController) {
      controller = streamController;
    },
  });
  return { stream, controller };
}

function stubIdleClarify(transcript: TranscriptMsg[] = [], urls: string[] = []) {
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      urls.push(url);
      if (url.endsWith('/clarify')) {
        return jsonResponse({ started: true, active: false, transcript });
      }
      return jsonResponse([]);
    }),
  );
}

function stubLiveClarify(live: ReturnType<typeof controllableStream>, urls: string[] = []) {
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      urls.push(url);
      if (url.endsWith('/clarify')) {
        return jsonResponse({ started: true, active: true, transcript: [] });
      }
      if (url.endsWith('/clarify/stream')) {
        return new Response(live.stream, {
          status: 200,
          headers: { 'content-type': 'application/x-ndjson' },
        });
      }
      return jsonResponse([]);
    }),
  );
}

function renderChat(requestId: string, layoutControls = true) {
  return render(
    <ClarifyChat
      requestId={requestId}
      started
      commands={[]}
      onError={() => {}}
      layoutControls={layoutControls}
    />,
  );
}

afterEach(() => {
  document.body.style.overflow = '';
});

describe('ClarifyChat view and layout controls', () => {
  it('defaults to the HTML chat and leaves the old DOM alone when controls are off', () => {
    stubIdleClarify();
    const { unmount } = renderChat('req-layout-default');
    expect(screen.getByTestId('chat-panel')).toHaveAttribute('data-view', 'chat');
    expect(screen.getByRole('button', { name: 'Chat' })).toHaveAttribute('aria-pressed', 'true');
    expect(screen.getByRole('button', { name: 'Terminal' })).toHaveAttribute(
      'aria-pressed',
      'false',
    );
    expect(screen.getByRole('button', { name: 'Agent log' })).toHaveAttribute(
      'aria-pressed',
      'false',
    );
    expect(screen.queryByTestId('terminal-transcript')).not.toBeInTheDocument();
    expect(screen.queryByTestId('agent-log-transcript')).not.toBeInTheDocument();
    unmount();

    renderChat('req-layout-off', false);
    expect(screen.queryByRole('group', { name: 'Chat view' })).not.toBeInTheDocument();
    expect(screen.getByTestId('chat-panel')).toHaveAttribute('data-view', 'chat');
  });

  it('persists the view and keeps the composer draft across a toggle and remount', async () => {
    stubIdleClarify();
    const view = renderChat('req-layout-toggle');
    const composer = await screen.findByPlaceholderText('Ask a question...');
    fireEvent.change(composer, { target: { value: 'keep this draft' } });

    fireEvent.click(screen.getByRole('button', { name: 'Terminal' }));
    expect(screen.getByTestId('chat-panel')).toHaveAttribute('data-view', 'terminal');
    expect(screen.getByTestId('terminal-transcript')).toBeInTheDocument();
    expect(screen.getByPlaceholderText('Ask a question...')).toHaveValue('keep this draft');
    expect(JSON.parse(window.localStorage.getItem('aps-chat-layout:v1') ?? '{}')).toEqual({
      view: 'terminal',
      height: 416,
    });

    fireEvent.click(screen.getByRole('button', { name: 'Agent log' }));
    expect(screen.getByTestId('chat-panel')).toHaveAttribute('data-view', 'agent');
    expect(screen.getByTestId('agent-log-transcript')).toBeInTheDocument();
    expect(screen.getByPlaceholderText('Ask a question...')).toHaveValue('keep this draft');
    expect(JSON.parse(window.localStorage.getItem('aps-chat-layout:v1') ?? '{}')).toEqual({
      view: 'agent',
      height: 416,
    });

    view.unmount();
    stubIdleClarify();
    renderChat('req-layout-toggle');
    expect(await screen.findByRole('button', { name: 'Agent log' })).toHaveAttribute(
      'aria-pressed',
      'true',
    );
    expect(screen.getByTestId('agent-log-transcript')).toBeInTheDocument();
  }, CASE_TIMEOUT_MS);

  it('renders a hydrated transcript in the terminal view', async () => {
    stubIdleClarify([
      { role: 'you', kind: 'text', text: 'hello agent', ts: 1 },
      { role: 'agent', kind: 'text', text: 'hello human', ts: 2 },
      {
        role: 'agent',
        kind: 'tool',
        text: '',
        toolId: 'tool-1',
        toolName: 'aps_read',
        toolInput: '{"file":"x"}',
        toolResult: 'ok',
        ts: 3,
      },
      { role: 'agent', kind: 'text', text: '⚠ boom', ts: 4 },
    ]);
    renderChat('req-layout-hydrated');
    fireEvent.click(screen.getByRole('button', { name: 'Terminal' }));

    expect(await screen.findByText('$ hello agent', undefined, { timeout: ASYNC_TIMEOUT_MS })).toBeInTheDocument();
    expect(screen.getByText('hello human')).toBeInTheDocument();
    expect(screen.getByText('▸ aps_read {"file":"x"}')).toBeInTheDocument();
    expect(screen.getByText('↳ ok')).toBeInTheDocument();
    expect(screen.getByText('⚠ boom')).toHaveClass('text-red-400');
    fireEvent.click(screen.getByRole('button', { name: 'Enter fullscreen chat' }));
    expect(screen.getByTestId('chat-panel')).toHaveAttribute('data-fullscreen', 'true');
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(screen.getByTestId('chat-panel')).toHaveAttribute('data-fullscreen', 'false');
  }, CASE_TIMEOUT_MS);

  it('keeps a live stream running while the view changes and never sends again', async () => {
    const live = controllableStream();
    const urls: string[] = [];
    stubLiveClarify(live, urls);
    renderChat('req-layout-live');

    expect(
      await screen.findByText(WORKING_BANNER, undefined, { timeout: ASYNC_TIMEOUT_MS }),
    ).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Terminal' }));
    fireEvent.click(screen.getByRole('button', { name: 'Enter fullscreen chat' }));
    expect(screen.getByTestId('chat-panel')).toHaveAttribute('data-fullscreen', 'true');

    await act(async () => {
      live.controller.enqueue(encoder.encode('{"t":"text","text":"streamed"}\n'));
      live.controller.enqueue(
        encoder.encode('{"t":"tool","id":"tool-1","name":"aps_read","input":"{\\"file\\":\\"a\\"}"}\n'),
      );
      live.controller.enqueue(
        encoder.encode('{"t":"tool_result","id":"tool-1","text":"contents","isError":false}\n'),
      );
      live.controller.enqueue(encoder.encode('{"t":"error","message":"boom"}\n'));
      live.controller.enqueue(
        encoder.encode(
          '{"t":"agent_log","harness":"claude","stream":"stdout","text":"{\\"ready\\":true}","ts":1}\n',
        ),
      );
      live.controller.enqueue(
        encoder.encode(
          '{"t":"agent_log","harness":"claude","stream":"stderr","text":"raw warning","ts":2}\n',
        ),
      );
    });

    expect(
      await screen.findByText('streamed', undefined, { timeout: ASYNC_TIMEOUT_MS }),
    ).toBeInTheDocument();
    expect(screen.getByText('▸ aps_read {"file":"a"}')).toBeInTheDocument();
    expect(screen.getByText('↳ contents')).toBeInTheDocument();
    expect(screen.getByText('⚠ boom')).toHaveClass('text-red-400');

    fireEvent.click(screen.getByRole('button', { name: 'Agent log' }));
    expect(await screen.findByText(/"ready": true/, undefined, { timeout: ASYNC_TIMEOUT_MS })).toBeInTheDocument();
    expect(screen.getByText('raw warning')).toBeInTheDocument();
    expect(urls.filter((url) => url.endsWith('/clarify/send'))).toHaveLength(0);

    fireEvent.click(screen.getByRole('button', { name: 'Chat' }));
    expect(screen.queryByText('raw warning')).not.toBeInTheDocument();
    expect(screen.getByText('streamed')).toBeInTheDocument();
    expect(urls.filter((url) => url.endsWith('/clarify/send'))).toHaveLength(0);

    await act(async () => {
      live.controller.close();
    });
  }, CASE_TIMEOUT_MS);

  it('clears raw agent lines when the turn ends', async () => {
    const live = controllableStream();
    const urls: string[] = [];
    stubLiveClarify(live, urls);
    renderChat('req-layout-agent-done');

    await screen.findByText(WORKING_BANNER, undefined, { timeout: ASYNC_TIMEOUT_MS });
    fireEvent.click(screen.getByRole('button', { name: 'Agent log' }));

    await act(async () => {
      live.controller.enqueue(
        encoder.encode('{"t":"agent_log","harness":"claude","stream":"stdout","text":"raw line","ts":1}\n'),
      );
    });
    expect(await screen.findByText('raw line', undefined, { timeout: ASYNC_TIMEOUT_MS })).toBeInTheDocument();

    await act(async () => {
      live.controller.enqueue(
        encoder.encode('{"t":"done","request":null,"transcript":[]}\n'),
      );
      live.controller.close();
    });

    expect(await screen.findByText(/No live agent output/, undefined, { timeout: ASYNC_TIMEOUT_MS })).toBeInTheDocument();
    expect(screen.queryByText('raw line')).not.toBeInTheDocument();
    expect(urls.filter((url) => url.endsWith('/clarify/send'))).toHaveLength(0);
  }, CASE_TIMEOUT_MS);

  it('enters fullscreen, locks body scroll, and exits with Escape and the control', async () => {
    stubIdleClarify();
    document.body.style.overflow = 'scroll';
    renderChat('req-layout-fullscreen');
    const panel = screen.getByTestId('chat-panel');

    fireEvent.click(screen.getByRole('button', { name: 'Enter fullscreen chat' }));
    expect(panel).toHaveAttribute('data-fullscreen', 'true');
    expect(document.body.style.overflow).toBe('hidden');

    fireEvent.keyDown(window, { key: 'Escape' });
    expect(panel).toHaveAttribute('data-fullscreen', 'false');
    expect(document.body.style.overflow).toBe('scroll');

    fireEvent.click(screen.getByRole('button', { name: 'Enter fullscreen chat' }));
    expect(panel).toHaveAttribute('data-fullscreen', 'true');
    fireEvent.click(screen.getByRole('button', { name: 'Exit fullscreen chat' }));
    expect(panel).toHaveAttribute('data-fullscreen', 'false');
    expect(document.body.style.overflow).toBe('scroll');
  }, CASE_TIMEOUT_MS);

  it('clamps and persists a resized height, supports the keyboard, and resets', async () => {
    stubIdleClarify();
    const view = renderChat('req-layout-resize');
    const panel = screen.getByTestId('chat-panel');
    const handle = screen.getByRole('separator', { name: 'Resize chat panel' });
    expect(panel).toHaveAttribute('data-height', '416');
    expect(handle).toHaveAttribute('aria-valuemin', '240');
    expect(handle).toHaveAttribute('aria-valuemax', '720');

    fireEvent.mouseDown(handle, { clientY: 500 });
    fireEvent.mouseMove(window, { clientY: 400 });
    fireEvent.mouseUp(window);
    expect(panel).toHaveAttribute('data-height', '516');
    expect(JSON.parse(window.localStorage.getItem('aps-chat-layout:v1') ?? '{}').height).toBe(516);

    fireEvent.mouseDown(handle, { clientY: 500 });
    fireEvent.mouseMove(window, { clientY: -1000 });
    fireEvent.mouseUp(window);
    expect(panel).toHaveAttribute('data-height', '720');

    fireEvent.keyDown(handle, { key: 'Home' });
    expect(panel).toHaveAttribute('data-height', '240');
    fireEvent.keyDown(handle, { key: 'End' });
    expect(panel).toHaveAttribute('data-height', '720');
    fireEvent.keyDown(handle, { key: 'ArrowDown' });
    expect(panel).toHaveAttribute('data-height', '696');

    fireEvent.click(screen.getByRole('button', { name: 'Reset chat size' }));
    expect(panel).toHaveAttribute('data-height', '416');

    window.localStorage.setItem(
      'aps-chat-layout:v1',
      JSON.stringify({ view: 'terminal', height: 600 }),
    );
    view.unmount();
    renderChat('req-layout-resize');
    expect(await screen.findByRole('button', { name: 'Terminal' })).toHaveAttribute(
      'aria-pressed',
      'true',
    );
    expect(screen.getByTestId('chat-panel')).toHaveAttribute('data-height', '600');
  }, CASE_TIMEOUT_MS);

  it('clamps an out-of-range stored height on mount', async () => {
    window.localStorage.setItem(
      'aps-chat-layout:v1',
      JSON.stringify({ view: 'chat', height: 9999 }),
    );
    stubIdleClarify();
    renderChat('req-layout-clamp');
    expect(await screen.findByTestId('chat-panel')).toHaveAttribute('data-height', '720');
  }, CASE_TIMEOUT_MS);
});
