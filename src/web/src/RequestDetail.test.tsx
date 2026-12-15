import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { RequestDetail, REQUEST_ROW_POLL_MS } from './RequestDetail';
import { jsonResponse, makeCellsFeed, makeRequest, makeUsageResponse } from './test/fixtures';
import { waitForUi } from './test/waitFor';
import type { CellDetail, Request, TranscriptMsg, UsageResponse, UsageTotals } from './types';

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
  options: {
    models?: 'ok' | 'fail' | 'empty';
    usage?: UsageResponse;
    /** Branch the harness-terminal status read reports, as after a first ensure. */
    terminalBranch?: string | null;
    /** Gate the status read so a case can edit the form before it lands. */
    terminalStatusGate?: Promise<void>;
    /** Extra per-call gates for the row read, consumed in order. */
    requestGates?: Promise<void>[];
  } = {},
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
        const gate = options.requestGates?.shift();
        if (gate) await gate;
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
      if (
        url === '/api/requests/req-1/harness-terminal' &&
        (init?.method ?? 'GET') === 'GET'
      ) {
        if (options.terminalStatusGate) await options.terminalStatusGate;
        return jsonResponse({
          available: true,
          owner: 'human',
          humanHeld: false,
          session: null,
          agentStatus: 'idle',
          branch:
            options.terminalBranch === undefined
              ? request.branch
              : options.terminalBranch,
        });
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

  it('fills in the branch the first terminal ensure stored without reloading the request', async () => {
    const { urls } = installFetch(
      makeRequest({
        id: 'req-1',
        cellId: cell.id,
        model: 'claude-opus-5-5',
        branch: null,
      }),
      cell,
      undefined,
      { terminalBranch: 'aps/req-1' },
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
    // The metadata pill and the pane header read one row, so both update.
    expect(screen.getAllByText('aps/req-1')).toHaveLength(2);
    // The row poll may read the request again later; what this case pins is that
    // the branch came from the status read rather than a reload.
    expect(urls.filter((url) => url === '/api/requests/req-1').length).toBeGreaterThanOrEqual(1);
  }, REQUEST_DETAIL_TEST_TIMEOUT_MS);

  it('keeps an unsaved edit when the first ensure supplies the branch', async () => {
    let release!: () => void;
    const terminalStatusGate = new Promise<void>((resolve) => {
      release = resolve;
    });
    installFetch(
      makeRequest({
        id: 'req-1',
        cellId: cell.id,
        model: 'claude-opus-5-5',
        branch: null,
      }),
      cell,
      undefined,
      { terminalBranch: 'aps/req-1', terminalStatusGate },
    );

    render(
      <RequestDetail
        id="req-1"
        onClose={() => {}}
        onError={() => {}}
        cellsFeed={makeCellsFeed({ cells: [cell] })}
      />,
    );

    const title = await screen.findByLabelText('Title', undefined, {
      timeout: ASYNC_TIMEOUT_MS,
    });
    fireEvent.change(title, { target: { value: 'Edited title' } });
    expect(title).toHaveValue('Edited title');
    expect(screen.queryByText('aps/req-1')).not.toBeInTheDocument();

    await act(async () => {
      release();
    });

    const pane = screen.getByTestId('request-harness-terminal');
    await waitFor(
      () =>
        expect(within(pane).getByTestId('request-terminal-context')).toHaveTextContent(
          'aps/req-1',
        ),
      { timeout: ASYNC_TIMEOUT_MS },
    );
    expect(screen.getByLabelText('Title')).toHaveValue('Edited title');
  }, REQUEST_DETAIL_TEST_TIMEOUT_MS);

  it('keeps the branch when a row read that started before the ensure lands afterwards', async () => {
    let releaseStale!: () => void;
    const staleGate = new Promise<void>((resolve) => {
      releaseStale = resolve;
    });
    const { urls } = installFetch(
      makeRequest({
        id: 'req-1',
        cellId: cell.id,
        model: 'claude-opus-5-5',
        branch: null,
      }),
      cell,
      undefined,
      { terminalBranch: 'aps/req-1', requestGates: [Promise.resolve(), staleGate] },
    );

    const view = render(
      <RequestDetail
        id="req-1"
        onClose={() => {}}
        onError={() => {}}
        cellsFeed={makeCellsFeed({ cells: [cell] })}
      />,
    );

    let pane = await screen.findByTestId('request-harness-terminal');
    await waitFor(
      () =>
        expect(within(pane).getByTestId('request-terminal-context')).toHaveTextContent(
          'aps/req-1',
        ),
      { timeout: ASYNC_TIMEOUT_MS },
    );

    // A fresh callback identity re-runs `load`; this second row read still carries
    // the pre-worktree snapshot (branch: null) and is released afterwards.
    view.rerender(
      <RequestDetail
        id="req-1"
        onClose={() => {}}
        onError={() => {}}
        cellsFeed={makeCellsFeed({ cells: [cell] })}
      />,
    );
    await waitFor(
      () =>
        expect(urls.filter((url) => url === '/api/requests/req-1').length).toBeGreaterThanOrEqual(2),
      { timeout: ASYNC_TIMEOUT_MS },
    );

    await act(async () => {
      releaseStale();
    });
    await act(async () => {});

    pane = screen.getByTestId('request-harness-terminal');
    // The stale snapshot carries `branch: null`; the drawer must keep the branch
    // the status read already reported. The pill reads the same row.
    expect(screen.getAllByText('aps/req-1').some((node) => !pane.contains(node))).toBe(true);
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

interface PendingFetch {
  url: string;
  respond: (body: unknown) => void;
  fail: () => void;
}

function deferredFetch(url: string): { pending: PendingFetch; promise: Promise<Response> } {
  let settle!: { respond: (body: unknown) => void; fail: () => void };
  const promise = new Promise<Response>((resolve, reject) => {
    settle = {
      respond: (body) => resolve(jsonResponse(body)),
      fail: () => reject(new Error(`${url} failed`)),
    };
  });
  return { pending: { url, ...settle }, promise };
}

// Two request ids on one fetch stub: rows and thread data answer immediately
// unless a test gates them, so a stale response can be released on demand.
function installSwitchingFetch(options: {
  rows: Record<string, Request>;
  usage?: Record<string, UsageResponse>;
  transcripts?: Record<string, TranscriptMsg[]>;
  gateRequests?: string[];
  gateUsage?: string[];
  gateClarify?: string[];
  /** Gate a mutation by `<METHOD> <path>`, for example `PATCH /api/requests/req-1`. */
  gateMutations?: string[];
  /** Serve `active: true` from `/clarify` so the fallback chat streams on mount. */
  activeClarify?: string[];
  /** Answer the harness terminal ensure with 503 so the fallback chat renders. */
  terminalUnavailable?: boolean;
  workflow?: (url: string) => Response | undefined;
  /** Serve a GET (for example the clarify NDJSON stream) instead of JSON. */
  stream?: (url: string) => Response | undefined;
}) {
  const pending: PendingFetch[] = [];
  const patched: Record<string, unknown>[] = [];
  const urls: string[] = [];
  const hold = (url: string) => {
    const entry = deferredFetch(url);
    pending.push(entry.pending);
    return entry.promise;
  };

  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      urls.push(url);
      const method = init?.method ?? 'GET';
      if (options.stream) {
        const streamed = options.stream(url);
        if (streamed) return streamed;
      }
      if (options.workflow && method === 'POST') {
        const streamed = options.workflow(url);
        if (streamed) return streamed;
      }
      const mutation = `${method} ${url}`;
      if (method !== 'GET' && options.gateMutations?.includes(mutation)) return hold(mutation);

      const row = /^\/api\/requests\/([^/?]+)$/.exec(url);
      if (row) {
        const requestId = row[1]!;
        if (method === 'PATCH') {
          const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
          patched.push(body);
          return jsonResponse({ ...options.rows[requestId], ...body });
        }
        if (options.gateRequests?.includes(requestId)) return hold(url);
        return jsonResponse(options.rows[requestId]);
      }
      const clarify = /^\/api\/requests\/([^/?]+)\/clarify$/.exec(url);
      if (clarify) {
        const requestId = clarify[1]!;
        if (options.gateClarify?.includes(requestId)) return hold(url);
        const active = options.activeClarify?.includes(requestId) ?? false;
        return jsonResponse({
          started: active,
          active,
          transcript: options.transcripts?.[requestId] ?? [],
        });
      }
      const ensure = /^\/api\/requests\/([^/?]+)\/harness-terminal\/ensure$/.exec(url);
      if (ensure) {
        if (options.terminalUnavailable) {
          return jsonResponse({ error: 'unavailable', message: 'terminal unavailable' }, 503);
        }
        const session = {
          id: `${ensure[1]}-harness`,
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
      const seen = /^\/api\/requests\/([^/?]+)\/seen$/.exec(url);
      if (seen) return jsonResponse(options.rows[seen[1]!]);
      if (url.startsWith('/api/usage')) {
        const requestId = new URL(url, 'http://aps.test').searchParams.get('requestId') ?? '';
        if (options.gateUsage?.includes(requestId)) return hold(url);
        const usage = options.usage?.[requestId];
        return usage
          ? jsonResponse(usage)
          : jsonResponse({ error: 'not_found', message: 'no usage' }, 404);
      }
      if (url === '/api/commands') return jsonResponse([]);
      if (url.startsWith('/api/skills')) return jsonResponse([]);
      if (url.startsWith('/api/models')) return jsonResponse(models('claude'));
      return jsonResponse([]);
    }),
  );
  return { pending, patched, urls };
}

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

describe('RequestDetail card switching', () => {
  const first = makeRequest({
    id: 'req-1',
    cellId: cell.id,
    model: 'claude-opus-5-5',
    title: 'First request',
  });
  const second = makeRequest({
    id: 'req-2',
    cellId: cell.id,
    model: 'claude-opus-5-5',
    title: 'Second request',
  });

  function drawer(
    requestId: string,
    onError: (message: string) => void = () => {},
    onChanged?: () => void,
  ) {
    return (
      <RequestDetail
        id={requestId}
        onClose={() => {}}
        onError={onError}
        onChanged={onChanged}
        cellsFeed={makeCellsFeed({ cells: [cell] })}
      />
    );
  }

  // The shell keys the drawer by request id; this mirrors that mount.
  function keyedDrawer(requestId: string) {
    return (
      <RequestDetail
        key={requestId}
        id={requestId}
        onClose={() => {}}
        onError={() => {}}
        cellsFeed={makeCellsFeed({ cells: [cell] })}
      />
    );
  }

  function usageWithTurns(turns: number): UsageResponse {
    const usage = makeUsageResponse();
    return { ...usage, totals: { ...usage.totals, turns } };
  }

  it('ignores a slower request response from the card the drawer already left', async () => {
    const onError = vi.fn();
    const { pending } = installSwitchingFetch({
      rows: { 'req-1': first, 'req-2': second },
      gateRequests: ['req-1', 'req-2'],
    });
    const view = render(drawer('req-1', onError));

    await waitFor(() => expect(pending).toHaveLength(1));
    view.rerender(drawer('req-2', onError));
    await waitFor(() => expect(pending).toHaveLength(2));
    const [stale, newest] = pending.splice(0);
    expect(stale!.url).toContain('/api/requests/req-1');
    expect(newest!.url).toContain('/api/requests/req-2');

    expect(screen.getByText('Loading request...')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Save changes' })).not.toBeInTheDocument();

    await act(async () => {
      newest!.respond(second);
    });
    expect(screen.getByTestId('request-title')).toHaveTextContent('Second request');

    await act(async () => {
      stale!.respond(first);
    });
    expect(screen.getByTestId('request-title')).toHaveTextContent('Second request');
    expect(screen.queryByText('First request')).not.toBeInTheDocument();
    expect(onError).not.toHaveBeenCalled();
  }, REQUEST_DETAIL_TEST_TIMEOUT_MS);

  it('keeps the newest response when the operator switches away and back', async () => {
    const { pending } = installSwitchingFetch({
      rows: { 'req-1': first, 'req-2': second },
      gateRequests: ['req-1'],
    });
    const view = render(drawer('req-1'));

    await waitFor(() => expect(pending).toHaveLength(1));
    view.rerender(drawer('req-2'));
    expect(await screen.findByText('Second request')).toBeInTheDocument();

    view.rerender(drawer('req-1'));
    await waitFor(() => expect(pending).toHaveLength(2));
    const [stale, newest] = pending.splice(0);

    await act(async () => {
      newest!.respond({ ...first, title: 'First request (fresh)' });
    });
    expect(screen.getByTestId('request-title')).toHaveTextContent('First request (fresh)');

    await act(async () => {
      stale!.respond({ ...first, title: 'First request (stale)' });
    });
    expect(screen.getByTestId('request-title')).toHaveTextContent('First request (fresh)');
    expect(screen.queryByText('First request (stale)')).not.toBeInTheDocument();
  }, REQUEST_DETAIL_TEST_TIMEOUT_MS);

  it('ignores a slower usage response from the card the drawer already left', async () => {
    const { pending } = installSwitchingFetch({
      rows: { 'req-1': first, 'req-2': second },
      gateUsage: ['req-1', 'req-2'],
    });
    const view = render(drawer('req-1'));

    await waitFor(() => expect(pending).toHaveLength(1));
    view.rerender(drawer('req-2'));
    expect(await screen.findByText('Second request')).toBeInTheDocument();
    await waitFor(() => expect(pending).toHaveLength(2));
    const [stale, newest] = pending.splice(0);
    expect(stale!.url).toContain('requestId=req-1');
    expect(newest!.url).toContain('requestId=req-2');

    await act(async () => {
      newest!.respond(usageWithTurns(11));
    });
    const card = await screen.findByTestId('request-usage-card');
    expect(within(card).getByText('11')).toBeInTheDocument();

    await act(async () => {
      stale!.respond(usageWithTurns(3));
    });
    expect(within(card).getByText('11')).toBeInTheDocument();
    expect(within(card).queryByText('3')).not.toBeInTheDocument();
  }, REQUEST_DETAIL_TEST_TIMEOUT_MS);

  it('keeps the usage card when a superseded usage request fails', async () => {
    const onError = vi.fn();
    const { pending } = installSwitchingFetch({
      rows: { 'req-1': first, 'req-2': second },
      gateUsage: ['req-1', 'req-2'],
    });
    const view = render(drawer('req-1', onError));

    await waitFor(() => expect(pending).toHaveLength(1));
    view.rerender(drawer('req-2', onError));
    expect(await screen.findByText('Second request')).toBeInTheDocument();
    await waitFor(() => expect(pending).toHaveLength(2));
    const [stale, newest] = pending.splice(0);

    await act(async () => {
      newest!.respond(usageWithTurns(11));
    });
    const card = await screen.findByTestId('request-usage-card');

    await act(async () => {
      stale!.fail();
    });
    expect(within(card).getByText('11')).toBeInTheDocument();
    expect(onError).not.toHaveBeenCalled();
  }, REQUEST_DETAIL_TEST_TIMEOUT_MS);

  it('shows the loading state until the new card row and thread land together', async () => {
    const doneFirst = { ...first, state: 'done' as const };
    const doneSecond = { ...second, state: 'done' as const };
    const { pending } = installSwitchingFetch({
      rows: { 'req-1': doneFirst, 'req-2': doneSecond },
      transcripts: {
        'req-1': [{ role: 'agent', kind: 'text', text: 'first card output', ts: 1 }],
      },
      gateClarify: ['req-2'],
    });
    const view = render(drawer('req-1'));

    expect(await screen.findByText('first card output')).toBeInTheDocument();
    view.rerender(drawer('req-2'));
    await waitFor(() => expect(pending).toHaveLength(1));
    expect(screen.getByText('Loading request...')).toBeInTheDocument();
    expect(screen.queryByText('first card output')).not.toBeInTheDocument();

    await act(async () => {
      pending[0]!.respond({
        started: false,
        transcript: [{ role: 'agent', kind: 'text', text: 'second card output', ts: 2 }],
      });
    });
    expect(screen.getByTestId('request-title')).toHaveTextContent('Second request');
    expect(screen.getByText('second card output')).toBeInTheDocument();
    expect(screen.queryByText('first card output')).not.toBeInTheDocument();
  }, REQUEST_DETAIL_TEST_TIMEOUT_MS);

  it('ignores a workflow stream and its done payload after the drawer moved on', async () => {
    const live = controllableNdjson();
    const onError = vi.fn();
    const onChanged = vi.fn();
    installSwitchingFetch({
      rows: { 'req-1': first, 'req-2': second },
      workflow: (url) => (url === '/api/requests/req-1/dispatch' ? live.response : undefined),
    });

    const view = render(drawer('req-1', onError, onChanged));
    fireEvent.click(await screen.findByRole('button', { name: 'Dispatch' }, { timeout: ASYNC_TIMEOUT_MS }));

    view.rerender(drawer('req-2', onError, onChanged));
    expect(await screen.findByTestId('request-title')).toHaveTextContent('Second request');

    await act(async () => {
      live.push({ t: 'text', text: 'first stream output' });
      live.push({ t: 'error', message: 'first stream failed' });
      live.push({
        t: 'done',
        request: first,
        transcript: [{ role: 'agent', kind: 'text', text: 'first done output', ts: 1 }],
      });
      live.close();
      await Promise.resolve();
    });

    expect(onError).not.toHaveBeenCalled();
    expect(onChanged).toHaveBeenCalled();
    expect(screen.queryByText('first stream output')).not.toBeInTheDocument();
    expect(screen.queryByText('first done output')).not.toBeInTheDocument();
    expect(screen.getByTestId('request-title')).toHaveTextContent('Second request');
  }, REQUEST_DETAIL_TEST_TIMEOUT_MS);

  it('does not resync a request after the drawer moved on', async () => {
    const live = controllableNdjson();
    const { urls } = installSwitchingFetch({
      rows: { 'req-1': first, 'req-2': second },
      workflow: (url) => (url === '/api/requests/req-1/dispatch' ? live.response : undefined),
    });

    const view = render(drawer('req-1'));
    fireEvent.click(await screen.findByRole('button', { name: 'Dispatch' }, { timeout: ASYNC_TIMEOUT_MS }));

    view.rerender(drawer('req-2'));
    expect(await screen.findByTestId('request-title')).toHaveTextContent('Second request');
    const before = urls.length;

    await act(async () => {
      live.close();
      await Promise.resolve();
    });
    // The newly shown card's own startup traffic (model discovery, the pane's
    // ensure, its status read) may still be in flight; what this case forbids is
    // the finished req-1 stream resyncing req-1 after the drawer moved on.
    expect(urls.slice(before).filter((url) => url.includes('/req-1'))).toEqual([]);
  }, REQUEST_DETAIL_TEST_TIMEOUT_MS);

  it('opens a clean drawer when the shell switches requests', async () => {
    installSwitchingFetch({ rows: { 'req-1': first, 'req-2': second } });

    const view = render(keyedDrawer('req-1'));
    const title = await screen.findByDisplayValue('First request');
    fireEvent.change(title, { target: { value: 'Unsaved first edit' } });
    fireEvent.click(screen.getByRole('button', { name: 'Drop' }));
    expect(screen.getByRole('button', { name: 'Confirm?' })).toBeInTheDocument();

    view.rerender(keyedDrawer('req-2'));
    expect(await screen.findByDisplayValue('Second request')).toBeInTheDocument();
    expect(screen.queryByDisplayValue('Unsaved first edit')).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Confirm?' })).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Drop' })).toBeInTheDocument();
    expect(screen.queryByText('Saved')).not.toBeInTheDocument();
  }, REQUEST_DETAIL_TEST_TIMEOUT_MS);

  it('fetches a request again after the drawer visited another one', async () => {
    const { urls } = installSwitchingFetch({ rows: { 'req-1': first, 'req-2': second } });

    const view = render(keyedDrawer('req-1'));
    expect(await screen.findByDisplayValue('First request')).toBeInTheDocument();
    view.rerender(keyedDrawer('req-2'));
    expect(await screen.findByDisplayValue('Second request')).toBeInTheDocument();
    view.rerender(keyedDrawer('req-1'));
    expect(await screen.findByDisplayValue('First request')).toBeInTheDocument();
    expect(urls.filter((url) => url === '/api/requests/req-1').length).toBeGreaterThanOrEqual(2);
  }, REQUEST_DETAIL_TEST_TIMEOUT_MS);

  it('ignores a save that resolves after the drawer moved to another request', async () => {
    const onError = vi.fn();
    const onChanged = vi.fn();
    const { pending } = installSwitchingFetch({
      rows: { 'req-1': first, 'req-2': second },
      gateMutations: ['PATCH /api/requests/req-1'],
    });
    const view = render(drawer('req-1', onError, onChanged));

    const title = await screen.findByDisplayValue('First request', undefined, {
      timeout: ASYNC_TIMEOUT_MS,
    });
    fireEvent.change(title, { target: { value: 'First edit' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save changes' }));
    await waitFor(() => expect(pending).toHaveLength(1), { timeout: ASYNC_TIMEOUT_MS });
    expect(pending[0]!.url).toBe('PATCH /api/requests/req-1');

    view.rerender(drawer('req-2', onError, onChanged));
    expect(
      await screen.findByDisplayValue('Second request', undefined, { timeout: ASYNC_TIMEOUT_MS }),
    ).toBeInTheDocument();

    await act(async () => {
      pending[0]!.respond({ ...first, title: 'First saved', state: 'review' });
    });

    expect(screen.getByTestId('request-title')).toHaveTextContent('Second request');
    expect(screen.getByDisplayValue('Second request')).toBeInTheDocument();
    expect(screen.queryByText('First saved')).not.toBeInTheDocument();
    expect(screen.queryByText('Saved')).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Save changes' })).toBeEnabled();
    expect(onError).not.toHaveBeenCalled();
    expect(onChanged).toHaveBeenCalledTimes(1);
  }, REQUEST_DETAIL_TEST_TIMEOUT_MS);

  it('ignores a save failure from the card the drawer already left', async () => {
    const onError = vi.fn();
    const { pending } = installSwitchingFetch({
      rows: { 'req-1': first, 'req-2': second },
      gateMutations: ['PATCH /api/requests/req-1'],
    });
    const view = render(drawer('req-1', onError));

    await screen.findByDisplayValue('First request', undefined, { timeout: ASYNC_TIMEOUT_MS });
    fireEvent.click(screen.getByRole('button', { name: 'Save changes' }));
    await waitFor(() => expect(pending).toHaveLength(1), { timeout: ASYNC_TIMEOUT_MS });

    view.rerender(drawer('req-2', onError));
    expect(
      await screen.findByDisplayValue('Second request', undefined, { timeout: ASYNC_TIMEOUT_MS }),
    ).toBeInTheDocument();

    await act(async () => {
      pending[0]!.fail();
    });

    expect(screen.getByTestId('request-title')).toHaveTextContent('Second request');
    expect(screen.getByRole('button', { name: 'Save changes' })).toBeEnabled();
    expect(onError).not.toHaveBeenCalled();
  }, REQUEST_DETAIL_TEST_TIMEOUT_MS);

  it('ignores a transition that resolves after the drawer moved to another request', async () => {
    const onError = vi.fn();
    const onChanged = vi.fn();
    const dispatching = { ...first, state: 'dispatch' as const };
    const { pending } = installSwitchingFetch({
      rows: { 'req-1': dispatching, 'req-2': second },
      gateMutations: ['POST /api/requests/req-1/transition'],
    });
    const view = render(drawer('req-1', onError, onChanged));

    fireEvent.click(
      await screen.findByRole('button', { name: 'Send to review' }, { timeout: ASYNC_TIMEOUT_MS }),
    );
    await waitFor(() => expect(pending).toHaveLength(1), { timeout: ASYNC_TIMEOUT_MS });
    expect(pending[0]!.url).toBe('POST /api/requests/req-1/transition');

    view.rerender(drawer('req-2', onError, onChanged));
    expect(
      await screen.findByDisplayValue('Second request', undefined, { timeout: ASYNC_TIMEOUT_MS }),
    ).toBeInTheDocument();

    await act(async () => {
      pending[0]!.respond({ ...dispatching, state: 'review', title: 'First moved' });
    });

    expect(screen.getByTestId('request-title')).toHaveTextContent('Second request');
    expect(screen.getByDisplayValue('Second request')).toBeInTheDocument();
    expect(screen.queryByText('First moved')).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Drop' })).toBeEnabled();
    expect(onError).not.toHaveBeenCalled();
    expect(onChanged).toHaveBeenCalledTimes(1);
  }, REQUEST_DETAIL_TEST_TIMEOUT_MS);

  it('ignores a drop that resolves after the drawer moved to another request', async () => {
    const onError = vi.fn();
    const onChanged = vi.fn();
    const { pending } = installSwitchingFetch({
      rows: { 'req-1': first, 'req-2': second },
      gateMutations: ['POST /api/requests/req-1/drop'],
    });
    const view = render(drawer('req-1', onError, onChanged));

    await screen.findByDisplayValue('First request', undefined, { timeout: ASYNC_TIMEOUT_MS });
    fireEvent.click(screen.getByRole('button', { name: 'Drop' }));
    fireEvent.click(screen.getByRole('button', { name: 'Confirm?' }));
    await waitFor(() => expect(pending).toHaveLength(1), { timeout: ASYNC_TIMEOUT_MS });

    view.rerender(drawer('req-2', onError, onChanged));
    expect(
      await screen.findByDisplayValue('Second request', undefined, { timeout: ASYNC_TIMEOUT_MS }),
    ).toBeInTheDocument();

    await act(async () => {
      pending[0]!.respond({ ...first, state: 'dropped', title: 'First dropped' });
    });

    expect(screen.getByTestId('request-title')).toHaveTextContent('Second request');
    expect(screen.queryByText('First dropped')).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Drop' })).toBeEnabled();
    expect(onError).not.toHaveBeenCalled();
    expect(onChanged).toHaveBeenCalledTimes(1);
  }, REQUEST_DETAIL_TEST_TIMEOUT_MS);

  it('ignores an index-and-finalize that resolves after the drawer moved to another request', async () => {
    const onError = vi.fn();
    const onChanged = vi.fn();
    const finalizingFirst = { ...first, state: 'finalize' as const, title: 'First finalize' };
    const finalizingSecond = { ...second, state: 'finalize' as const, title: 'Second finalize' };
    const { pending } = installSwitchingFetch({
      rows: { 'req-1': finalizingFirst, 'req-2': finalizingSecond },
      gateMutations: ['POST /api/requests/req-1/index'],
    });
    const view = render(drawer('req-1', onError, onChanged));

    await screen.findByDisplayValue('First finalize', undefined, { timeout: ASYNC_TIMEOUT_MS });
    fireEvent.click(screen.getByRole('button', { name: 'Index and finalize' }));
    fireEvent.click(screen.getByRole('button', { name: 'Confirm index?' }));
    await waitFor(() => expect(pending).toHaveLength(1), { timeout: ASYNC_TIMEOUT_MS });

    view.rerender(drawer('req-2', onError, onChanged));
    expect(
      await screen.findByDisplayValue('Second finalize', undefined, { timeout: ASYNC_TIMEOUT_MS }),
    ).toBeInTheDocument();

    await act(async () => {
      pending[0]!.respond({ ...finalizingFirst, state: 'done', title: 'First closed' });
    });

    expect(screen.getByTestId('request-title')).toHaveTextContent('Second finalize');
    expect(screen.queryByText('First closed')).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Index and finalize' })).toBeEnabled();
    expect(onError).not.toHaveBeenCalled();
    expect(onChanged).toHaveBeenCalledTimes(1);
  }, REQUEST_DETAIL_TEST_TIMEOUT_MS);

  it('still reports a current request mutation failure', async () => {
    const onError = vi.fn();
    const dispatching = { ...first, state: 'dispatch' as const };
    const { pending } = installSwitchingFetch({
      rows: { 'req-1': dispatching },
      gateMutations: ['POST /api/requests/req-1/transition'],
    });
    render(drawer('req-1', onError));

    fireEvent.click(
      await screen.findByRole('button', { name: 'Send to review' }, { timeout: ASYNC_TIMEOUT_MS }),
    );
    await waitFor(() => expect(pending).toHaveLength(1), { timeout: ASYNC_TIMEOUT_MS });

    await act(async () => {
      pending[0]!.fail();
    });

    expect(onError).toHaveBeenCalledTimes(1);
    expect(screen.getByRole('button', { name: 'Send to review' })).toBeEnabled();
  }, REQUEST_DETAIL_TEST_TIMEOUT_MS);

  it('clears an armed confirm and saved flag on an unkeyed request switch', async () => {
    installSwitchingFetch({ rows: { 'req-1': first, 'req-2': second } });
    const view = render(drawer('req-1'));

    await screen.findByDisplayValue('First request', undefined, { timeout: ASYNC_TIMEOUT_MS });
    fireEvent.click(screen.getByRole('button', { name: 'Save changes' }));
    expect(await screen.findByText('Saved', undefined, { timeout: ASYNC_TIMEOUT_MS })).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Drop' }));
    expect(screen.getByRole('button', { name: 'Confirm?' })).toBeInTheDocument();

    view.rerender(drawer('req-2'));
    expect(
      await screen.findByDisplayValue('Second request', undefined, { timeout: ASYNC_TIMEOUT_MS }),
    ).toBeInTheDocument();
    expect(screen.queryByText('Saved')).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Confirm?' })).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Drop' })).toBeEnabled();
  }, REQUEST_DETAIL_TEST_TIMEOUT_MS);

  it('does not let an old action clear the new request busy state', async () => {
    const onError = vi.fn();
    const onChanged = vi.fn();
    const dispatchingSecond = { ...second, state: 'dispatch' as const };
    const { pending } = installSwitchingFetch({
      rows: { 'req-1': first, 'req-2': dispatchingSecond },
      gateMutations: [
        'PATCH /api/requests/req-1',
        'POST /api/requests/req-2/transition',
      ],
    });
    const view = render(drawer('req-1', onError, onChanged));

    await screen.findByDisplayValue('First request', undefined, { timeout: ASYNC_TIMEOUT_MS });
    fireEvent.click(screen.getByRole('button', { name: 'Save changes' }));
    await waitFor(() => expect(pending).toHaveLength(1), { timeout: ASYNC_TIMEOUT_MS });

    view.rerender(drawer('req-2', onError, onChanged));
    expect(
      await screen.findByDisplayValue('Second request', undefined, { timeout: ASYNC_TIMEOUT_MS }),
    ).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Save changes' })).toBeEnabled();

    fireEvent.click(screen.getByRole('button', { name: 'Send to review' }));
    await waitFor(() => expect(pending).toHaveLength(2), { timeout: ASYNC_TIMEOUT_MS });
    expect(screen.getByRole('button', { name: 'Drop' })).toBeDisabled();

    await act(async () => {
      pending[0]!.respond({ ...first, title: 'First saved' });
    });
    expect(screen.getByRole('button', { name: 'Drop' })).toBeDisabled();
    expect(screen.getByTestId('request-title')).toHaveTextContent('Second request');

    await act(async () => {
      pending[1]!.respond({ ...dispatchingSecond, state: 'review', title: 'Second moved' });
    });
    expect(screen.getByTestId('request-title')).toHaveTextContent('Second moved');
    expect(screen.getByRole('button', { name: 'Drop' })).toBeEnabled();
    expect(onError).not.toHaveBeenCalled();
    expect(onChanged).toHaveBeenCalledTimes(2);
  }, REQUEST_DETAIL_TEST_TIMEOUT_MS);

  it('clears stream text when an unkeyed drawer switches requests mid-stream', async () => {
    const live = controllableNdjson();
    const { pending } = installSwitchingFetch({
      rows: { 'req-1': first, 'req-2': second },
      workflow: (url) => (url === '/api/requests/req-1/dispatch' ? live.response : undefined),
    });
    const view = render(drawer('req-1'));

    fireEvent.click(
      await screen.findByRole('button', { name: 'Dispatch' }, { timeout: ASYNC_TIMEOUT_MS }),
    );
    await act(async () => {
      live.push({ t: 'text', text: 'before the switch' });
      await Promise.resolve();
    });
    expect(await screen.findByText('before the switch', undefined, { timeout: ASYNC_TIMEOUT_MS })).toBeInTheDocument();
    expect(pending).toHaveLength(0);

    view.rerender(drawer('req-2'));
    expect(
      await screen.findByDisplayValue('Second request', undefined, { timeout: ASYNC_TIMEOUT_MS }),
    ).toBeInTheDocument();
    expect(screen.queryByText('before the switch')).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Drop' })).toBeEnabled();
  }, REQUEST_DETAIL_TEST_TIMEOUT_MS);

  it('ignores ClarifyChat callbacks from the card the drawer already left', async () => {
    const live = controllableNdjson();
    const onError = vi.fn();
    const { urls } = installSwitchingFetch({
      rows: { 'req-1': first, 'req-2': second },
      activeClarify: ['req-1'],
      terminalUnavailable: true,
      stream: (url) =>
        url === '/api/requests/req-1/clarify/stream' ? live.response : undefined,
    });
    const view = render(drawer('req-1', onError));

    await waitFor(
      () => expect(urls).toContain('/api/requests/req-1/clarify/stream'),
      { timeout: ASYNC_TIMEOUT_MS },
    );
    view.rerender(drawer('req-2', onError));
    expect(
      await screen.findByDisplayValue('Second request', undefined, { timeout: ASYNC_TIMEOUT_MS }),
    ).toBeInTheDocument();
    const usageReads = () =>
      urls.filter((url) => url.startsWith('/api/usage') && url.includes('req-2')).length;
    const before = usageReads();

    await act(async () => {
      live.push({
        t: 'done',
        request: { ...first, title: 'First via chat' },
        transcript: [{ role: 'agent', kind: 'text', text: 'first chat output', ts: 1 }],
      });
      live.close();
      await Promise.resolve();
    });

    expect(screen.getByTestId('request-title')).toHaveTextContent('Second request');
    expect(screen.queryByText('First via chat')).not.toBeInTheDocument();
    expect(screen.queryByText('first chat output')).not.toBeInTheDocument();
    expect(usageReads()).toBe(before);
    expect(onError).not.toHaveBeenCalled();
  }, REQUEST_DETAIL_TEST_TIMEOUT_MS);

  it('applies current ClarifyChat request and usage callbacks', async () => {
    const live = controllableNdjson();
    const { urls } = installSwitchingFetch({
      rows: { 'req-1': first },
      activeClarify: ['req-1'],
      terminalUnavailable: true,
      stream: (url) =>
        url === '/api/requests/req-1/clarify/stream' ? live.response : undefined,
    });
    render(drawer('req-1'));

    await waitFor(
      () => expect(urls).toContain('/api/requests/req-1/clarify/stream'),
      { timeout: ASYNC_TIMEOUT_MS },
    );
    const usageReads = () =>
      urls.filter((url) => url.startsWith('/api/usage') && url.includes('req-1')).length;
    const before = usageReads();

    await act(async () => {
      live.push({
        t: 'done',
        request: { ...first, title: 'First via chat' },
        transcript: [{ role: 'agent', kind: 'text', text: 'current chat output', ts: 1 }],
      });
      live.close();
      await Promise.resolve();
    });

    await waitFor(
      () => expect(screen.getByTestId('request-title')).toHaveTextContent('First via chat'),
      { timeout: ASYNC_TIMEOUT_MS },
    );
    expect(
      await screen.findByText('current chat output', undefined, { timeout: ASYNC_TIMEOUT_MS }),
    ).toBeInTheDocument();
    await waitFor(() => expect(usageReads()).toBeGreaterThan(before), {
      timeout: ASYNC_TIMEOUT_MS,
    });
  }, REQUEST_DETAIL_TEST_TIMEOUT_MS);
});

// A turn the browser did not start is announced only by the request row: the
// master sets `agent_status` to `working` at the start and back to `idle` when
// the turn finishes, bumping `updated_at` both times.
describe('RequestDetail master turn', () => {
  const baseRow = makeRequest({
    id: 'req-1',
    cellId: cell.id,
    model: 'claude-opus-5-5',
    title: 'Master turn',
    agentStatus: 'idle',
    updatedAt: 1_000,
  });

  function drawer(onError: () => void = () => {}, onChanged: () => void = () => {}) {
    return (
      <RequestDetail
        id="req-1"
        onClose={() => {}}
        onError={onError}
        onChanged={onChanged}
        cellsFeed={makeCellsFeed({ cells: [cell] })}
      />
    );
  }

  function showTranscript() {
    fireEvent.click(screen.getByTestId('request-transcript-toggle'));
    expect(screen.getByTestId('request-harness-terminal')).toHaveAttribute(
      'data-view',
      'transcript',
    );
  }

  // `document.hidden` is a prototype getter; an own property shadows it for one
  // case and a delete restores the shared default.
  function setHidden(hidden: boolean) {
    Object.defineProperty(document, 'hidden', { configurable: true, value: hidden });
  }

  function resetHidden() {
    delete (document as unknown as { hidden?: boolean }).hidden;
  }

  it('follows a live master turn and adopts its finished transcript', async () => {
    const live = controllableNdjson();
    const onChanged = vi.fn();
    const rows: Record<string, Request> = {
      'req-1': { ...baseRow, agentStatus: 'working', updatedAt: 2_000 },
    };
    const transcripts: Record<string, TranscriptMsg[]> = { 'req-1': [] };
    const { urls } = installSwitchingFetch({
      rows,
      transcripts,
      stream: (url) => (url === '/api/requests/req-1/clarify/stream' ? live.response : undefined),
    });

    render(drawer(() => {}, onChanged));
    await screen.findByTestId('request-harness-terminal', undefined, { timeout: ASYNC_TIMEOUT_MS });
    await waitFor(() => expect(urls).toContain('/api/requests/req-1/clarify/stream'), {
      timeout: ASYNC_TIMEOUT_MS,
    });
    showTranscript();

    await act(async () => {
      live.push({ t: 'text', text: 'The master is drafting.' });
      await Promise.resolve();
    });
    expect(screen.getByTestId('transcript-pending')).toHaveTextContent('The master is drafting.');

    const finished: TranscriptMsg[] = [
      { role: 'agent', kind: 'text', text: 'Finished by the master.', ts: 2 },
    ];
    transcripts['req-1'] = finished;
    rows['req-1'] = { ...baseRow, updatedAt: 3_000 };
    await act(async () => {
      live.push({ t: 'done', request: rows['req-1'], transcript: finished });
      live.close();
      await Promise.resolve();
    });

    expect(
      await screen.findByText('Finished by the master.', undefined, { timeout: ASYNC_TIMEOUT_MS }),
    ).toBeInTheDocument();
    expect(screen.queryByTestId('transcript-pending')).not.toBeInTheDocument();
    expect(onChanged).toHaveBeenCalled();
  }, REQUEST_DETAIL_TEST_TIMEOUT_MS);

  it('settles a turn that started and ended between two row polls', async () => {
    vi.useFakeTimers();
    try {
      const rows: Record<string, Request> = { 'req-1': baseRow };
      const transcripts: Record<string, TranscriptMsg[]> = { 'req-1': [] };
      const { urls } = installSwitchingFetch({ rows, transcripts });
      render(drawer());
      await act(async () => {});
      showTranscript();
      expect(screen.queryByTestId('transcript-pending')).not.toBeInTheDocument();
      const usageReads = () => urls.filter((url) => url.startsWith('/api/usage')).length;
      expect(usageReads()).toBe(1);

      rows['req-1'] = { ...baseRow, updatedAt: 2_000 };
      transcripts['req-1'] = [
        { role: 'agent', kind: 'text', text: 'Short turn output', ts: 4 },
      ];
      await act(async () => {
        await vi.advanceTimersByTimeAsync(REQUEST_ROW_POLL_MS);
      });

      expect(await waitForUi(() => screen.getByText('Short turn output'))).toBeInTheDocument();
      expect(urls.filter((url) => url === '/api/requests/req-1/clarify')).toHaveLength(2);
      // The turn also wrote a usage row, so the card is re-read.
      expect(usageReads()).toBeGreaterThan(1);
    } finally {
      vi.useRealTimers();
    }
  }, REQUEST_DETAIL_TEST_TIMEOUT_MS);

  it('reads the saved thread when the follow stream reports no live turn', async () => {
    const rows: Record<string, Request> = {
      'req-1': { ...baseRow, agentStatus: 'working', updatedAt: 2_000 },
    };
    const transcripts: Record<string, TranscriptMsg[]> = {
      'req-1': [{ role: 'agent', kind: 'text', text: 'Already finished', ts: 5 }],
    };
    const { urls } = installSwitchingFetch({
      rows,
      transcripts,
      stream: (url) =>
        url === '/api/requests/req-1/clarify/stream' ? jsonResponse({ active: false }) : undefined,
    });

    render(drawer());
    await screen.findByTestId('request-harness-terminal', undefined, { timeout: ASYNC_TIMEOUT_MS });
    showTranscript();

    expect(
      await screen.findByText('Already finished', undefined, { timeout: ASYNC_TIMEOUT_MS }),
    ).toBeInTheDocument();
    expect(urls.filter((url) => url === '/api/requests/req-1/clarify')).toHaveLength(2);
    expect(screen.queryByTestId('transcript-pending')).not.toBeInTheDocument();
  }, REQUEST_DETAIL_TEST_TIMEOUT_MS);

  it('pauses the row poll while the tab is hidden and stops it on unmount', async () => {
    vi.useFakeTimers();
    try {
      const { urls } = installSwitchingFetch({ rows: { 'req-1': baseRow } });
      const view = render(drawer());
      await act(async () => {});
      const rowReads = () => urls.filter((url) => url === '/api/requests/req-1').length;
      expect(rowReads()).toBe(1);

      setHidden(true);
      document.dispatchEvent(new Event('visibilitychange'));
      await act(async () => {
        await vi.advanceTimersByTimeAsync(REQUEST_ROW_POLL_MS * 3);
      });
      expect(rowReads()).toBe(1);

      setHidden(false);
      document.dispatchEvent(new Event('visibilitychange'));
      await act(async () => {
        await vi.advanceTimersByTimeAsync(0);
      });
      expect(rowReads()).toBe(2);

      view.unmount();
      await act(async () => {
        await vi.advanceTimersByTimeAsync(REQUEST_ROW_POLL_MS * 3);
      });
      expect(rowReads()).toBe(2);
    } finally {
      resetHidden();
      vi.useRealTimers();
    }
  }, REQUEST_DETAIL_TEST_TIMEOUT_MS);

  it('never polls a terminal request', async () => {
    vi.useFakeTimers();
    try {
      const { urls } = installSwitchingFetch({ rows: { 'req-1': { ...baseRow, state: 'done' } } });
      render(drawer());
      await act(async () => {});
      await act(async () => {
        await vi.advanceTimersByTimeAsync(REQUEST_ROW_POLL_MS * 3);
      });
      expect(urls.filter((url) => url === '/api/requests/req-1')).toHaveLength(1);
    } finally {
      vi.useRealTimers();
    }
  }, REQUEST_DETAIL_TEST_TIMEOUT_MS);

  it('ignores a stale row and a row for another request', async () => {
    vi.useFakeTimers();
    try {
      const rows: Record<string, Request> = { 'req-1': baseRow };
      installSwitchingFetch({ rows });
      render(drawer());
      await act(async () => {});
      expect(screen.getByTestId('request-title')).toHaveTextContent('Master turn');

      rows['req-1'] = { ...baseRow, title: 'Older snapshot', updatedAt: baseRow.updatedAt - 1 };
      await act(async () => {
        await vi.advanceTimersByTimeAsync(REQUEST_ROW_POLL_MS);
      });
      expect(screen.getByTestId('request-title')).toHaveTextContent('Master turn');

      rows['req-1'] = {
        ...baseRow,
        id: 'req-2',
        title: 'Another request',
        updatedAt: baseRow.updatedAt + 1,
      };
      await act(async () => {
        await vi.advanceTimersByTimeAsync(REQUEST_ROW_POLL_MS);
      });
      expect(screen.getByTestId('request-title')).toHaveTextContent('Master turn');
    } finally {
      vi.useRealTimers();
    }
  }, REQUEST_DETAIL_TEST_TIMEOUT_MS);

  it('keeps an unsaved edit when a master turn settles', async () => {
    const live = controllableNdjson();
    const rows: Record<string, Request> = {
      'req-1': { ...baseRow, agentStatus: 'working', updatedAt: 2_000 },
    };
    installSwitchingFetch({
      rows,
      stream: (url) => (url === '/api/requests/req-1/clarify/stream' ? live.response : undefined),
    });

    render(drawer());
    const title = await screen.findByDisplayValue('Master turn', undefined, {
      timeout: ASYNC_TIMEOUT_MS,
    });
    fireEvent.change(title, { target: { value: 'Unsaved master edit' } });

    rows['req-1'] = { ...baseRow, agentStatus: 'idle', title: 'Renamed by the master', updatedAt: 3_000 };
    await act(async () => {
      live.push({ t: 'done', request: rows['req-1'], transcript: [] });
      live.close();
      await Promise.resolve();
    });

    expect(screen.getByTestId('request-title')).toHaveTextContent('Renamed by the master');
    expect(screen.getByDisplayValue('Unsaved master edit')).toBeInTheDocument();
  }, REQUEST_DETAIL_TEST_TIMEOUT_MS);
});
