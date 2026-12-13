import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { RequestDetail } from './RequestDetail';
import { jsonResponse, makeCellsFeed, makeRequest, makeUsageResponse } from './test/fixtures';
import type { CellDetail, Request, UsageResponse, UsageTotals } from './types';

// The harness override reloads models and the request. Give its queries and
// whole-case budget room under full-suite load while keeping them bounded.
const ASYNC_TIMEOUT_MS = 10_000;
const REQUEST_DETAIL_TEST_TIMEOUT_MS = 30_000;

const cell: CellDetail = {
  id: 'c1',
  name: 'Alpha',
  masterEnabled: true,
  masterIntervalMinutes: null,
  maxConcurrent: 3,
  harness: 'claude',
  model: 'claude-opus-5-5',
  effort: 'high',
  monthlyBudgetUsd: null,
  pauseOnExceeded: false,
  pauseOnUnknownCost: false,
  autocompactPercent: 80,
  turnTimeoutMs: null,
  process: null,
  createdAt: 1,
};

const opencodeCell: CellDetail = {
  ...cell,
  id: 'c2',
  name: 'OpenCode cell',
  harness: 'opencode',
  model: 'opencode-go/model-a',
};

function models(harness: 'claude' | 'opencode') {
  return {
    models:
      harness === 'claude'
        ? [
            { id: 'claude-opus-5-5', label: 'Opus 5.5' },
            { id: 'claude-sonnet-5-5', label: 'Sonnet 5.5' },
          ]
        : [{ id: 'opencode-go/model-a', label: 'OpenCode Model A' }],
    source: 'fallback',
    effortLevels: ['low', 'medium', 'high'],
    harness,
    supportsEffort: harness === 'claude',
    defaultModel: harness === 'opencode' ? 'opencode-go/model-a' : null,
  };
}

function installFetch(
  request = makeRequest({
    id: 'req-1',
    cellId: cell.id,
    model: 'claude-opus-5-5',
  }),
  activeCell = cell,
  requestGate?: Promise<void>,
  options: { models?: 'ok' | 'fail' | 'empty'; usage?: UsageResponse } = {},
) {
  const patched: Record<string, unknown>[] = [];
  const urls: string[] = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      urls.push(url);
      if (url === '/api/requests/req-1' && (init?.method ?? 'GET') === 'GET') {
        if (requestGate) await requestGate;
        return jsonResponse(request);
      }
      if (url === '/api/requests/req-1' && init?.method === 'PATCH') {
        const body = JSON.parse(String(init.body)) as Record<string, unknown>;
        patched.push(body);
        return jsonResponse({ ...request, ...body });
      }
      if (url === '/api/requests/req-1/clarify') {
        return jsonResponse({ started: false, transcript: [] });
      }
      if (url === '/api/requests/req-1/harness-terminal/ensure') {
        const session = {
          id: 'harness-1',
          pid: 1,
          shell: 'opencode',
          cwd: '/tmp/harness',
          createdAt: 1,
          lastActivityAt: 1,
          attached: 1,
          alive: true,
          exitCode: null,
          kind: 'harness',
        };
        return jsonResponse({ session, created: true, sessions: [session] });
      }
      if (url === '/api/requests/req-1/seen') return jsonResponse(request);
      if (url.startsWith('/api/usage')) {
        if (options.usage) return jsonResponse(options.usage);
        return jsonResponse({ error: 'not_found', message: 'no usage' }, 404);
      }
      if (url === '/api/commands') return jsonResponse([]);
      if (url.startsWith('/api/skills')) return jsonResponse([]);
      if (url.startsWith('/api/models') && options.models === 'fail') {
        return jsonResponse({ error: 'boom', message: 'model discovery failed' }, 500);
      }
      if (url.startsWith('/api/models') && options.models === 'empty') {
        return jsonResponse({ ...models('claude'), models: [] });
      }
      if (url === `/api/models?cellId=${activeCell.id}`) {
        return jsonResponse(models(activeCell.harness ?? 'claude'));
      }
      if (url === '/api/models') return jsonResponse(models('claude'));
      if (url === '/api/models?harness=opencode') return jsonResponse(models('opencode'));
      if (url === '/api/models?harness=claude') return jsonResponse(models('claude'));
      return jsonResponse([]);
    }),
  );
  return { patched, urls };
}

describe('RequestDetail harness override', () => {
  it('saves an override and resets the model when the effective harness changes', async () => {
    const { patched, urls } = installFetch();

    render(
      <RequestDetail
        id="req-1"
        onClose={() => {}}
        onError={() => {}}
        cellsFeed={makeCellsFeed({ cells: [cell] })}
      />,
    );

    const harness = await screen.findByRole('combobox', { name: /harness/i }, { timeout: ASYNC_TIMEOUT_MS });
    expect(await screen.findByText('Opus 5.5', undefined, { timeout: ASYNC_TIMEOUT_MS })).toBeInTheDocument();
    expect(screen.getByText('harness: Claude Code (cell Alpha)')).toBeInTheDocument();
    expect(await screen.findByTestId('request-harness-terminal')).toBeInTheDocument();
    expect(screen.queryByRole('group', { name: 'Chat view' })).not.toBeInTheDocument();
    expect(harness).toHaveValue('');

    fireEvent.change(harness, { target: { value: 'opencode' } });

    expect(await screen.findByText('OpenCode Model A', undefined, { timeout: ASYNC_TIMEOUT_MS })).toBeInTheDocument();
    await waitFor(() =>
      expect(screen.getByRole('combobox', { name: /^model/i })).toHaveValue(''), { timeout: ASYNC_TIMEOUT_MS },
    );
    expect(screen.getByText('harness: OpenCode (request override)')).toBeInTheDocument();
    expect(await screen.findByDisplayValue('—', undefined, { timeout: ASYNC_TIMEOUT_MS })).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Save changes' }));

    await waitFor(() => expect(patched).toHaveLength(1), { timeout: ASYNC_TIMEOUT_MS });
    expect(patched[0]).toMatchObject({ harness: 'opencode', model: null });
    expect(urls).not.toContain('/api/cells');
  }, REQUEST_DETAIL_TEST_TIMEOUT_MS);

  it('passes the request branch into the harness terminal header', async () => {
    installFetch(
      makeRequest({
        id: 'req-1',
        cellId: cell.id,
        model: 'claude-opus-5-5',
        branch: 'aps/req-1',
      }),
    );

    render(
      <RequestDetail
        id="req-1"
        onClose={() => {}}
        onError={() => {}}
        cellsFeed={makeCellsFeed({ cells: [cell] })}
      />,
    );

    const pane = await screen.findByTestId('request-harness-terminal');
    const context = within(pane).getByTestId('request-terminal-context');
    await waitFor(
      () => expect(context).toHaveTextContent('aps/req-1'),
      { timeout: ASYNC_TIMEOUT_MS },
    );
    expect(context).toHaveAttribute('title', 'aps/req-1');
  }, REQUEST_DETAIL_TEST_TIMEOUT_MS);

  it('shows an inherited OpenCode cell harness and disables effort', async () => {
    installFetch(
      makeRequest({
        id: 'req-1',
        cellId: opencodeCell.id,
        model: null,
      }),
      opencodeCell,
    );

    render(
      <RequestDetail
        id="req-1"
        onClose={() => {}}
        onError={() => {}}
        cellsFeed={makeCellsFeed({ cells: [opencodeCell] })}
      />,
    );

    expect(await screen.findByText('harness: OpenCode (cell OpenCode cell)')).toBeInTheDocument();
    expect(screen.getByRole('combobox', { name: /harness/i })).toHaveValue('');
    expect(await screen.findByDisplayValue('—', undefined, { timeout: ASYNC_TIMEOUT_MS })).toBeInTheDocument();
  }, REQUEST_DETAIL_TEST_TIMEOUT_MS);

  it('discovers the brain-default harness after an unassigned request loads', async () => {
    let releaseRequest!: () => void;
    const requestGate = new Promise<void>((resolve) => {
      releaseRequest = resolve;
    });
    const { urls } = installFetch(
      makeRequest({
        id: 'req-1',
        cellId: null,
        harness: null,
        model: null,
      }),
      cell,
      requestGate,
    );

    render(
      <RequestDetail
        id="req-1"
        onClose={() => {}}
        onError={() => {}}
        cellsFeed={makeCellsFeed({ cells: [cell] })}
      />,
    );

    expect(
      await screen.findByText('Loading request...', undefined, { timeout: ASYNC_TIMEOUT_MS }),
    ).toBeInTheDocument();
    expect(urls).not.toContain('/api/models');

    await act(async () => {
      releaseRequest();
    });

    expect(
      await screen.findByText('harness: Claude Code (brain default)', undefined, {
        timeout: ASYNC_TIMEOUT_MS,
      }),
    ).toBeInTheDocument();
    expect(screen.getByTestId('harness-effective')).toHaveAttribute('data-resolved', 'true');
    expect(
      await screen.findByText('Opus 5.5', undefined, { timeout: ASYNC_TIMEOUT_MS }),
    ).toBeInTheDocument();
    expect(screen.getByTestId('model-select')).toHaveAttribute('data-model-count', '2');
    expect(urls.filter((url) => url === '/api/models')).toHaveLength(1);

    fireEvent.change(screen.getByLabelText('Title'), { target: { value: 'Changed title' } });
    await waitFor(
      () => expect(screen.getByLabelText('Title')).toHaveValue('Changed title'),
      { timeout: ASYNC_TIMEOUT_MS },
    );
    expect(urls.filter((url) => url === '/api/models')).toHaveLength(1);
  }, REQUEST_DETAIL_TEST_TIMEOUT_MS);

  it('leaves the harness hint unresolved when model discovery fails', async () => {
    const onError = vi.fn();
    const { urls } = installFetch(
      makeRequest({
        id: 'req-1',
        cellId: null,
        harness: null,
        model: null,
      }),
      cell,
      undefined,
      { models: 'fail' },
    );

    render(
      <RequestDetail
        id="req-1"
        onClose={() => {}}
        onError={onError}
        cellsFeed={makeCellsFeed({ cells: [cell] })}
      />,
    );

    await screen.findByRole('combobox', { name: /harness/i }, { timeout: ASYNC_TIMEOUT_MS });
    await waitFor(() => expect(urls).toContain('/api/models'), { timeout: ASYNC_TIMEOUT_MS });
    await act(async () => {});

    const hint = screen.getByTestId('harness-effective');
    expect(hint).toHaveAttribute('data-resolved', 'false');
    expect(hint).toHaveTextContent('effective: not resolved (brain default)');
    expect(onError).not.toHaveBeenCalled();
  }, REQUEST_DETAIL_TEST_TIMEOUT_MS);

  it('treats a deleted cell as unassigned and never saves its id', async () => {
    const { patched, urls } = installFetch(
      makeRequest({ id: 'req-1', cellId: 'gone', model: null }),
    );

    render(
      <RequestDetail
        id="req-1"
        onClose={() => {}}
        onError={() => {}}
        cellsFeed={makeCellsFeed({ cells: [cell] })}
      />,
    );

    expect(
      await screen.findByText(
        "This request's cell was deleted; saving will leave it unassigned.",
        undefined,
        { timeout: ASYNC_TIMEOUT_MS },
      ),
    ).toBeInTheDocument();
    expect(screen.getByRole('combobox', { name: /cell/i })).toHaveValue('');
    expect(
      await screen.findByText('harness: Claude Code (brain default)'),
    ).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Save changes' }));
    await waitFor(() => expect(patched).toHaveLength(1), { timeout: ASYNC_TIMEOUT_MS });
    expect(patched[0]).toMatchObject({ cellId: null });
    expect(urls).not.toContain('/api/cells');
  }, REQUEST_DETAIL_TEST_TIMEOUT_MS);
  it('leaves the model list empty when the catalog is empty', async () => {
    const { urls } = installFetch(
      makeRequest({
        id: 'req-1',
        cellId: null,
        harness: null,
        model: null,
      }),
      cell,
      undefined,
      { models: 'empty' },
    );

    render(
      <RequestDetail
        id="req-1"
        onClose={() => {}}
        onError={() => {}}
        cellsFeed={makeCellsFeed({ cells: [cell] })}
      />,
    );

    await screen.findByRole('combobox', { name: /harness/i }, { timeout: ASYNC_TIMEOUT_MS });
    await waitFor(() => expect(urls).toContain('/api/models'), { timeout: ASYNC_TIMEOUT_MS });
    await waitFor(
      () =>
        expect(screen.getByTestId('harness-effective')).toHaveAttribute(
          'data-resolved',
          'true',
        ),
      { timeout: ASYNC_TIMEOUT_MS },
    );

    const modelSelect = screen.getByTestId('model-select');
    expect(modelSelect).toHaveAttribute('data-model-count', '0');
    expect(modelSelect.querySelectorAll('option')).toHaveLength(1);
    expect(modelSelect).toHaveTextContent('Harness default');
    expect(screen.queryByText('Opus 5.5')).not.toBeInTheDocument();
  }, REQUEST_DETAIL_TEST_TIMEOUT_MS);

});

describe('RequestDetail usage cache card', () => {
  function renderDetail() {
    return render(
      <RequestDetail
        id="req-1"
        onClose={() => {}}
        onError={() => {}}
        cellsFeed={makeCellsFeed({ cells: [cell] })}
      />,
    );
  }

  function usageWithTotals(overrides: Partial<UsageTotals>): UsageResponse {
    const usage = makeUsageResponse();
    return { ...usage, totals: { ...usage.totals, ...overrides } };
  }

  it('shows cache read/write and hit rate alongside the existing usage fields', async () => {
    installFetch(undefined, undefined, undefined, { usage: makeUsageResponse() });
    renderDetail();

    const card = await screen.findByTestId('request-usage-card', undefined, {
      timeout: ASYNC_TIMEOUT_MS,
    });
    expect(within(card).getByText('Cache R/W')).toBeInTheDocument();
    expect(within(card).getByText('10 / 5')).toBeInTheDocument();
    expect(within(card).getByText('Hit rate')).toBeInTheDocument();
    expect(within(card).getByText('7.4%')).toBeInTheDocument();
    expect(within(card).getByText('≈ $0.0160')).toBeInTheDocument();
    expect(within(card).getByText('2')).toBeInTheDocument();
    expect(within(card).getByText('177')).toBeInTheDocument();
    expect(within(card).getByText('0')).toBeInTheDocument();
    expect(within(card).getByText('Unpriced')).toBeInTheDocument();
  }, REQUEST_DETAIL_TEST_TIMEOUT_MS);

  it('renders a provider-reported zero as a real zero hit rate', async () => {
    installFetch(undefined, undefined, undefined, {
      usage: usageWithTotals({
        inputTokens: 120,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        cacheReadReportedTurns: 1,
      }),
    });
    renderDetail();

    const card = await screen.findByTestId('request-usage-card', undefined, {
      timeout: ASYNC_TIMEOUT_MS,
    });
    expect(within(card).getByText('0 / 0')).toBeInTheDocument();
    expect(within(card).getByText('0%')).toBeInTheDocument();
    expect(within(card).queryByText('—')).not.toBeInTheDocument();
    expect(within(card).getByText('≈ $0.0160')).toBeInTheDocument();
  }, REQUEST_DETAIL_TEST_TIMEOUT_MS);

  it('renders a dash when cache token data is absent', async () => {
    installFetch(undefined, undefined, undefined, {
      usage: usageWithTotals({
        cacheReadTokens: undefined,
        cacheWriteTokens: undefined,
      }),
    });
    renderDetail();

    const card = await screen.findByTestId('request-usage-card', undefined, {
      timeout: ASYNC_TIMEOUT_MS,
    });
    expect(within(card).getByText('— / —')).toBeInTheDocument();
    expect(within(card).getByText('—')).toBeInTheDocument();
    expect(within(card).getByText('≈ $0.0160')).toBeInTheDocument();
  }, REQUEST_DETAIL_TEST_TIMEOUT_MS);

  it('reports write-only cache activity as a real zero hit rate', async () => {
    installFetch(undefined, undefined, undefined, {
      usage: usageWithTotals({
        inputTokens: 120,
        cacheReadTokens: 0,
        cacheWriteTokens: 5,
      }),
    });
    renderDetail();

    const card = await screen.findByTestId('request-usage-card', undefined, {
      timeout: ASYNC_TIMEOUT_MS,
    });
    expect(within(card).getByText('0 / 5')).toBeInTheDocument();
    expect(within(card).getByText('0%')).toBeInTheDocument();
  }, REQUEST_DETAIL_TEST_TIMEOUT_MS);

  it('renders a dash for an unreported cache read while keeping the reported write', async () => {
    installFetch(undefined, undefined, undefined, {
      usage: usageWithTotals({
        inputTokens: 120,
        cacheReadTokens: 0,
        cacheWriteTokens: 5,
        cacheReadReportedTurns: 0,
        cacheWriteReportedTurns: 2,
      }),
    });
    renderDetail();

    const card = await screen.findByTestId('request-usage-card', undefined, {
      timeout: ASYNC_TIMEOUT_MS,
    });
    expect(within(card).getByText('— / 5')).toBeInTheDocument();
    expect(within(card).getByText('—')).toBeInTheDocument();
    expect(within(card).queryByText('0%')).not.toBeInTheDocument();
  }, REQUEST_DETAIL_TEST_TIMEOUT_MS);

  it('keeps the card hidden when the usage request fails', async () => {
    const { urls } = installFetch();
    renderDetail();

    await screen.findByRole('combobox', { name: /harness/i }, { timeout: ASYNC_TIMEOUT_MS });
    await waitFor(
      () => expect(urls.some((url) => url.startsWith('/api/usage'))).toBe(true),
      { timeout: ASYNC_TIMEOUT_MS },
    );
    await act(async () => {});

    expect(screen.queryByTestId('request-usage-card')).not.toBeInTheDocument();
  }, REQUEST_DETAIL_TEST_TIMEOUT_MS);
});

interface DrawerFetchOptions {
  rowGate?: (id: string) => Promise<void> | undefined;
  usageGate?: (id: string) => Promise<void> | undefined;
  usage?: (id: string) => UsageResponse | 'fail';
  workflow?: (url: string) => Response | undefined;
}

interface Gate {
  promise: Promise<void>;
  release: () => void;
}

function gate(): Gate {
  let release!: () => void;
  const promise = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { promise, release };
}

function gatesFor(): (id: string) => Gate {
  const gates = new Map<string, Gate>();
  return (id) => {
    let found = gates.get(id);
    if (!found) {
      found = gate();
      gates.set(id, found);
    }
    return found;
  };
}

function drawerSession(requestId: string) {
  return {
    id: `harness-${requestId}`,
    pid: 1,
    shell: 'opencode',
    cwd: '/tmp/harness',
    createdAt: 1,
    lastActivityAt: 1,
    attached: 1,
    alive: true,
    exitCode: null,
    kind: 'harness',
  };
}

/** Serve any number of drawer requests so one test can switch between them. */
function installDrawerFetch(requests: Request[], options: DrawerFetchOptions = {}) {
  const urls: string[] = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      urls.push(url);
      if (options.workflow && init?.method === 'POST') {
        const stream = options.workflow(url);
        if (stream) return stream;
      }
      for (const request of requests) {
        const base = `/api/requests/${request.id}`;
        if (url === base && (init?.method ?? 'GET') === 'GET') {
          const held = options.rowGate?.(request.id);
          if (held) await held;
          return jsonResponse(request);
        }
        if (url === `${base}/clarify`) {
          return jsonResponse({ started: request.clarifyStarted, transcript: [] });
        }
        if (url === `${base}/seen`) return jsonResponse(request);
        if (url === `${base}/harness-terminal/ensure`) {
          const session = drawerSession(request.id);
          return jsonResponse({ session, created: false, sessions: [session] });
        }
        if (url === `${base}/harness-terminal`) {
          return jsonResponse({ humanHeld: false, owner: null, agentStatus: request.agentStatus });
        }
      }
      if (url.startsWith('/api/usage')) {
        const requestId = new URL(url, 'http://localhost').searchParams.get('requestId') ?? '';
        const held = options.usageGate?.(requestId);
        if (held) await held;
        const usage = options.usage?.(requestId) ?? makeUsageResponse();
        if (usage === 'fail') return jsonResponse({ error: 'boom', message: 'usage failed' }, 500);
        return jsonResponse(usage);
      }
      if (url.startsWith('/api/models')) return jsonResponse(models('claude'));
      if (url === '/api/commands') return jsonResponse([]);
      if (url.startsWith('/api/skills')) return jsonResponse([]);
      return jsonResponse([]);
    }),
  );
  return { urls };
}

/** An NDJSON response whose events the test pushes after the drawer switches. */
function controllableNdjson() {
  let controller!: ReadableStreamDefaultController<Uint8Array>;
  const stream = new ReadableStream<Uint8Array>({
    start(streamController) {
      controller = streamController;
    },
  });
  const encoder = new TextEncoder();
  return {
    response: new Response(stream, {
      status: 200,
      headers: { 'content-type': 'application/x-ndjson' },
    }),
    push: (event: unknown) => controller.enqueue(encoder.encode(`${JSON.stringify(event)}\n`)),
    close: () => controller.close(),
  };
}

function usageWithTurns(turns: number): UsageResponse {
  const usage = makeUsageResponse();
  return { ...usage, totals: { ...usage.totals, turns } };
}

describe('RequestDetail request switching', () => {
  function drawerElement(
    id: string,
    handlers: { onError?: (message: string) => void; onChanged?: () => void; keyed?: boolean } = {},
  ) {
    return (
      <RequestDetail
        key={handlers.keyed ? id : undefined}
        id={id}
        onClose={() => {}}
        onError={handlers.onError ?? (() => {})}
        onChanged={handlers.onChanged}
        cellsFeed={makeCellsFeed({ cells: [cell] })}
      />
    );
  }

  it('keeps the newly selected request when an older row response lands last', async () => {
    const gateFor = gatesFor();
    const alpha = makeRequest({ id: 'req-1', title: 'Alpha request', body: 'alpha body', digest: 'alpha digest' });
    const beta = makeRequest({ id: 'req-2', title: 'Beta request', body: 'beta body', digest: 'beta digest' });
    installDrawerFetch([alpha, beta], { rowGate: (id) => gateFor(id).promise });

    const view = render(drawerElement('req-1'));
    await waitFor(() => expect(gateFor('req-1')).toBeDefined());
    view.rerender(drawerElement('req-2'));
    await waitFor(() => expect(gateFor('req-2')).toBeDefined());

    await act(async () => {
      gateFor('req-2').release();
    });
    expect(await screen.findByDisplayValue('Beta request')).toBeInTheDocument();

    await act(async () => {
      gateFor('req-1').release();
      await Promise.resolve();
    });
    expect(screen.getByDisplayValue('Beta request')).toBeInTheDocument();
    expect(screen.queryByDisplayValue('Alpha request')).not.toBeInTheDocument();
    expect(screen.queryByDisplayValue('alpha digest')).not.toBeInTheDocument();
  }, REQUEST_DETAIL_TEST_TIMEOUT_MS);

  it('drops an older row response that lands while the new request still loads', async () => {
    const gateFor = gatesFor();
    const alpha = makeRequest({ id: 'req-1', title: 'Alpha request', digest: 'alpha digest' });
    const beta = makeRequest({ id: 'req-2', title: 'Beta request' });
    installDrawerFetch([alpha, beta], { rowGate: (id) => gateFor(id).promise });

    const view = render(drawerElement('req-1'));
    await waitFor(() => expect(gateFor('req-1')).toBeDefined());
    view.rerender(drawerElement('req-2'));
    await waitFor(() => expect(gateFor('req-2')).toBeDefined());

    await act(async () => {
      gateFor('req-1').release();
      await Promise.resolve();
    });
    expect(screen.queryByDisplayValue('Alpha request')).not.toBeInTheDocument();

    await act(async () => {
      gateFor('req-2').release();
    });
    expect(await screen.findByDisplayValue('Beta request')).toBeInTheDocument();
    expect(screen.queryByDisplayValue('Alpha request')).not.toBeInTheDocument();
  }, REQUEST_DETAIL_TEST_TIMEOUT_MS);

  it('ignores a slower usage response from a request the drawer left', async () => {
    const gateFor = gatesFor();
    const alpha = makeRequest({ id: 'req-1', title: 'Alpha request' });
    const beta = makeRequest({ id: 'req-2', title: 'Beta request' });
    installDrawerFetch([alpha, beta], {
      usageGate: (id) => gateFor(id).promise,
      usage: (id) => usageWithTurns(id === 'req-1' ? 7 : 3),
    });

    const view = render(drawerElement('req-1'));
    expect(await screen.findByDisplayValue('Alpha request')).toBeInTheDocument();
    view.rerender(drawerElement('req-2'));
    expect(await screen.findByDisplayValue('Beta request')).toBeInTheDocument();

    await act(async () => {
      gateFor('req-2').release();
    });
    const card = await screen.findByTestId('request-usage-card', undefined, { timeout: ASYNC_TIMEOUT_MS });
    expect(within(card).getByText('3')).toBeInTheDocument();

    await act(async () => {
      gateFor('req-1').release();
      await Promise.resolve();
    });
    const kept = await screen.findByTestId('request-usage-card');
    expect(within(kept).getByText('3')).toBeInTheDocument();
    expect(within(kept).queryByText('7')).not.toBeInTheDocument();
  }, REQUEST_DETAIL_TEST_TIMEOUT_MS);

  it('ignores a late usage failure from a request the drawer left', async () => {
    const gateFor = gatesFor();
    const onError = vi.fn();
    const alpha = makeRequest({ id: 'req-1', title: 'Alpha request' });
    const beta = makeRequest({ id: 'req-2', title: 'Beta request' });
    installDrawerFetch([alpha, beta], {
      usageGate: (id) => gateFor(id).promise,
      usage: (id) => (id === 'req-1' ? 'fail' : usageWithTurns(3)),
    });

    const view = render(drawerElement('req-1', { onError }));
    expect(await screen.findByDisplayValue('Alpha request')).toBeInTheDocument();
    view.rerender(drawerElement('req-2', { onError }));
    expect(await screen.findByDisplayValue('Beta request')).toBeInTheDocument();

    await act(async () => {
      gateFor('req-2').release();
    });
    const card = await screen.findByTestId('request-usage-card', undefined, { timeout: ASYNC_TIMEOUT_MS });
    expect(within(card).getByText('3')).toBeInTheDocument();

    await act(async () => {
      gateFor('req-1').release();
      await Promise.resolve();
    });
    expect(screen.getByTestId('request-usage-card')).toBeInTheDocument();
    expect(within(screen.getByTestId('request-usage-card')).getByText('3')).toBeInTheDocument();
    expect(onError).not.toHaveBeenCalled();
  }, REQUEST_DETAIL_TEST_TIMEOUT_MS);

  it('ignores a workflow stream and its done payload after the drawer moved on', async () => {
    const live = controllableNdjson();
    const onError = vi.fn();
    const onChanged = vi.fn();
    const alpha = makeRequest({ id: 'req-1', title: 'Alpha request', state: 'clarify' });
    const beta = makeRequest({ id: 'req-2', title: 'Beta request', state: 'clarify' });
    installDrawerFetch([alpha, beta], {
      workflow: (url) => (url === '/api/requests/req-1/dispatch' ? live.response : undefined),
    });

    const view = render(drawerElement('req-1', { onError, onChanged }));
    fireEvent.click(await screen.findByRole('button', { name: 'Dispatch' }, { timeout: ASYNC_TIMEOUT_MS }));

    view.rerender(drawerElement('req-2', { onError, onChanged }));
    expect(await screen.findByDisplayValue('Beta request')).toBeInTheDocument();

    await act(async () => {
      live.push({ t: 'text', text: 'alpha stream' });
      live.push({ t: 'error', message: 'alpha stream failed' });
      live.push({
        t: 'done',
        request: alpha,
        transcript: [{ role: 'agent', kind: 'text', text: 'alpha transcript', ts: 1 }],
      });
      live.close();
      await Promise.resolve();
    });

    expect(onError).not.toHaveBeenCalled();
    expect(onChanged).toHaveBeenCalled();
    expect(screen.queryByText('alpha stream')).not.toBeInTheDocument();
    expect(screen.queryByText('alpha transcript')).not.toBeInTheDocument();
    expect(screen.getByDisplayValue('Beta request')).toBeInTheDocument();
  }, REQUEST_DETAIL_TEST_TIMEOUT_MS);

  it('does not resync a request after the drawer moved on', async () => {
    const live = controllableNdjson();
    const alpha = makeRequest({ id: 'req-1', title: 'Alpha request', state: 'clarify' });
    const beta = makeRequest({ id: 'req-2', title: 'Beta request', state: 'clarify' });
    const { urls } = installDrawerFetch([alpha, beta], {
      workflow: (url) => (url === '/api/requests/req-1/dispatch' ? live.response : undefined),
    });

    const view = render(drawerElement('req-1'));
    fireEvent.click(await screen.findByRole('button', { name: 'Dispatch' }, { timeout: ASYNC_TIMEOUT_MS }));

    view.rerender(drawerElement('req-2'));
    expect(await screen.findByDisplayValue('Beta request')).toBeInTheDocument();
    const before = urls.filter((url) => url === '/api/requests/req-1').length;

    await act(async () => {
      live.close();
      await Promise.resolve();
    });
    expect(urls.filter((url) => url === '/api/requests/req-1')).toHaveLength(before);
  }, REQUEST_DETAIL_TEST_TIMEOUT_MS);

  it('opens a clean drawer when the shell switches requests', async () => {
    const alpha = makeRequest({ id: 'req-1', title: 'Alpha request' });
    const beta = makeRequest({ id: 'req-2', title: 'Beta request' });
    installDrawerFetch([alpha, beta]);

    const view = render(drawerElement('req-1', { keyed: true }));
    const title = await screen.findByDisplayValue('Alpha request');
    fireEvent.change(title, { target: { value: 'Unsaved alpha edit' } });
    fireEvent.click(screen.getByRole('button', { name: 'Drop' }));
    expect(screen.getByRole('button', { name: 'Confirm?' })).toBeInTheDocument();

    view.rerender(drawerElement('req-2', { keyed: true }));
    expect(await screen.findByDisplayValue('Beta request')).toBeInTheDocument();
    expect(screen.queryByDisplayValue('Unsaved alpha edit')).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Confirm?' })).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Drop' })).toBeInTheDocument();
    expect(screen.queryByText('Saved')).not.toBeInTheDocument();
  }, REQUEST_DETAIL_TEST_TIMEOUT_MS);

  it('fetches a request again after the drawer visited another one', async () => {
    const alpha = makeRequest({ id: 'req-1', title: 'Alpha request' });
    const beta = makeRequest({ id: 'req-2', title: 'Beta request' });
    const { urls } = installDrawerFetch([alpha, beta]);

    const view = render(drawerElement('req-1', { keyed: true }));
    expect(await screen.findByDisplayValue('Alpha request')).toBeInTheDocument();
    view.rerender(drawerElement('req-2', { keyed: true }));
    expect(await screen.findByDisplayValue('Beta request')).toBeInTheDocument();
    view.rerender(drawerElement('req-1', { keyed: true }));
    expect(await screen.findByDisplayValue('Alpha request')).toBeInTheDocument();
    expect(screen.queryByDisplayValue('Beta request')).not.toBeInTheDocument();
    expect(urls.filter((url) => url === '/api/requests/req-1')).toHaveLength(2);
  }, REQUEST_DETAIL_TEST_TIMEOUT_MS);
});
