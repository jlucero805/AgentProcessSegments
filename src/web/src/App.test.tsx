import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import App from './App';
import {
  jsonResponse,
  makeProcessResponse,
  makeRequest,
  makeUsageResponse,
  makeUsageTotals,
} from './test/fixtures';
import { waitForUi } from './test/waitFor';
import { readTerminalLayout, updateTerminalLayout } from './terminalLayout';
import type { BudgetAlert, CellDetail, Request } from './types';

vi.mock('./TerminalPanel', () => ({
  TerminalPanel: ({
    onClose,
    onSessionsChanged,
    status,
  }: {
    onClose: () => void;
    onSessionsChanged?: () => void;
    status?: { persistent?: boolean } | null;
  }) => (
    <div data-testid="terminal-panel" data-persistent={String(status?.persistent)}>
      <button type="button" onClick={onClose}>
        Hide terminal
      </button>
      <button type="button" onClick={() => onSessionsChanged?.()}>
        Session changed
      </button>
    </div>
  ),
  TerminalUnavailable: ({ onClose, reason }: { onClose: () => void; reason?: string }) => (
    <div data-testid="terminal-unavailable" data-reason={reason}>
      <button type="button" onClick={onClose}>
        Dismiss terminal unavailable
      </button>
    </div>
  ),
}));

// These flows chain several reloads (banners, cells, budgets). Give their queries and
// whole-case budgets room under full-suite load while keeping them bounded.
const ASYNC_TIMEOUT_MS = 10_000;
const APP_TEST_TIMEOUT_MS = 30_000;

// Scorecard navigation chains two summary fetches. Keep its cases bounded but give
// them room when the rest of the suite (or the host) is contending.
const SCORECARDS_QUERY_TIMEOUT_MS = 20_000;
const SCORECARDS_CASE_TIMEOUT_MS = 60_000;

const EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'];

const DOC_PAGES = [
  { slug: 'getting-started', title: 'Getting started', group: 'Getting started' },
  { slug: '07-process-segments', title: 'Process segments', group: 'Guides' },
  { slug: '08-user-workflows', title: 'User workflows', group: 'Guides' },
];

const DOCS: Record<string, unknown> = {
  'getting-started': {
    slug: 'getting-started',
    title: 'Getting started',
    group: 'Getting started',
    markdown: '# Help article\n\nHelp article body.\n\n## Setup',
    updatedAt: 1,
  },
  '07-process-segments': {
    slug: '07-process-segments',
    title: 'Process segments',
    group: 'Guides',
    markdown: '# Process segments\n\nProcess segments article.',
    updatedAt: 2,
  },
  '08-user-workflows': {
    slug: '08-user-workflows',
    title: 'User workflows',
    group: 'Guides',
    markdown: [
      '# User workflows',
      '',
      'Configure alert delivery.',
      '',
      '### Verify webhook signatures',
      '',
      'Verify the raw body.',
    ].join('\n'),
    updatedAt: 3,
  },
};

function makeCell(id = 'c1', name = 'Alpha'): CellDetail {
  const process = makeProcessResponse();
  return {
    id,
    name,
    masterEnabled: true,
    masterIntervalMinutes: 3,
    maxConcurrent: 3,
    harness: null,
    model: null,
    effort: null,
    monthlyBudgetUsd: null,
    pauseOnExceeded: false,
    pauseOnUnknownCost: false,
    autocompactPercent: 80,
    turnTimeoutMs: null,
    process: { version: process.version, segments: process.segments },
    createdAt: 1,
  };
}

function makeScopedUsageResponse() {
  return makeUsageResponse({
    byCell: [{ key: 'c1', label: 'Alpha', ...makeUsageTotals() }],
    byCellSegment: [
      {
        key: 'c1:implement',
        label: 'Implement',
        cellId: 'c1',
        cellLabel: 'Alpha',
        segment: 'implement',
        wallMs: 3_600_000,
        activeMs: 600_000,
        ...makeUsageTotals(),
      },
    ],
  });
}

function installScopedUsage(cells: CellDetail[]) {
  const usageUrls: string[] = [];
  const usage = makeScopedUsageResponse();
  const baseFetch = installFetch(makeRequest({ id: 'a', title: 'Row scope' }), [], cells);
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.startsWith('/api/usage')) {
        usageUrls.push(url);
        return jsonResponse(usage);
      }
      return baseFetch(input, init);
    }),
  );
  return usageUrls;
}

function makeBudgetAlert(overrides: Partial<BudgetAlert> = {}): BudgetAlert {
  return {
    id: 'alert-1',
    scope: 'overall',
    cellId: null,
    cellName: null,
    threshold: 'warning',
    alertAtPercent: 80,
    budgetUsd: 100,
    spendUsd: 85,
    unknownCostTurns: 1,
    periodStart: Date.UTC(2026, 10, 1),
    createdAt: 10,
    acknowledgedAt: null,
    ...overrides,
  };
}

function makePausedBudgetView(overridden = false) {
  const periodStart = Date.UTC(2026, 10, 1);
  const periodEnd = Date.UTC(2026, 11, 1);
  return {
    periodStart,
    periodEnd,
    alertAtPercent: 80,
    statuses: [
      {
        scope: 'overall',
        cellId: null,
        cellName: null,
        label: 'Overall',
        periodStart,
        periodEnd,
        budgetUsd: 100,
        spendUsd: 100,
        remainingUsd: 0,
        percentUsed: 100,
        pricedTurns: 3,
        unknownCostTurns: 0,
        spendIsLowerBound: false,
        state: 'exceeded',
        pauseOnExceeded: true,
        pauseOnUnknownCost: false,
        capSpendUsd: 100,
        capSpendIsLowerBound: false,
        unpricedTurns: 0,
        paused: true,
        pauseReason: 'cap_reached',
        overrideId: overridden ? 'o1' : null,
        overrideExpiresAt: overridden ? Date.UTC(2026, 10, 15, 13) : null,
      },
    ],
    alerts: [],
    pauses: [
      {
        scope: 'overall',
        cellId: null,
        cellName: null,
        label: 'Overall',
        reason: 'cap_reached',
        periodStart,
        periodEnd,
        budgetUsd: 100,
        spendUsd: 100,
        spendIsLowerBound: false,
        unpricedTurns: 0,
        percentUsed: 100,
      },
    ],
    overrides: overridden
      ? [
          {
            id: 'o1',
            scope: 'overall',
            cellId: null,
            cellName: null,
            periodStart,
            createdAt: Date.UTC(2026, 10, 15, 12),
            updatedAt: Date.UTC(2026, 10, 15, 12),
            expiresAt: Date.UTC(2026, 10, 15, 13),
            note: null,
            revokedAt: null,
          },
        ]
      : [],
  };
}

function makeCellPausedBudgetView(cell: CellDetail, paused = true) {
  const periodStart = Date.UTC(2026, 10, 1);
  const periodEnd = Date.UTC(2026, 11, 1);
  const budgetUsd = cell.monthlyBudgetUsd ?? 100;
  return {
    periodStart,
    periodEnd,
    alertAtPercent: 80,
    statuses: paused
      ? [
          {
            scope: 'cell',
            cellId: cell.id,
            cellName: cell.name,
            label: cell.name,
            periodStart,
            periodEnd,
            budgetUsd,
            spendUsd: budgetUsd,
            remainingUsd: 0,
            percentUsed: 100,
            pricedTurns: 3,
            unknownCostTurns: 0,
            spendIsLowerBound: false,
            state: 'exceeded',
            pauseOnExceeded: true,
            pauseOnUnknownCost: false,
            capSpendUsd: budgetUsd,
            capSpendIsLowerBound: false,
            unpricedTurns: 0,
            paused: true,
            pauseReason: 'cap_reached',
            overrideId: null,
            overrideExpiresAt: null,
          },
        ]
      : [],
    alerts: [],
    pauses: paused
      ? [
          {
            scope: 'cell',
            cellId: cell.id,
            cellName: cell.name,
            label: cell.name,
            reason: 'cap_reached',
            periodStart,
            periodEnd,
            budgetUsd,
            spendUsd: budgetUsd,
            spendIsLowerBound: false,
            unpricedTurns: 0,
            percentUsed: 100,
          },
        ]
      : [],
    overrides: [],
  };
}

function installFetch(
  request: Request,
  transcript: unknown[] = [],
  cells: CellDetail[] = [],
  budgetAlerts: BudgetAlert[] = [],
  feedReports: unknown[] = [],
  extra: { requests?: Request[]; rowGate?: (id: string) => Promise<void> | undefined } = {},
) {
  const requests = [request, ...(extra.requests ?? [])];
  const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (url === '/api/cells') return jsonResponse(cells);
    if (url === '/api/terminal') {
      return jsonResponse({
        available: true,
        cwd: '/tmp/terminal',
        sessions: 0,
        persistent: true,
      });
    }
    if (url === '/api/terminals') return jsonResponse([]);
    if (url.startsWith('/api/cells/')) {
      const id = decodeURIComponent(url.slice('/api/cells/'.length).split('?')[0] ?? '');
      const cell = cells.find((item) => item.id === id);
      return cell ? jsonResponse(cell) : jsonResponse({ error: 'not_found' }, 404);
    }
    if (url === '/api/commands') return jsonResponse([]);
    if (url === '/api/docs') return jsonResponse({ pages: DOC_PAGES });
    if (url.startsWith('/api/docs/')) {
      const slug = decodeURIComponent(url.slice('/api/docs/'.length).split('?')[0] ?? '');
      const doc = DOCS[slug];
      return doc ? jsonResponse(doc) : jsonResponse({ error: 'not_found' }, 404);
    }
    if (url.startsWith('/api/models')) {
      const cellId = new URL(url, 'http://localhost').searchParams.get('cellId');
      const cell = cells.find((item) => item.id === cellId);
      const harness = cell?.harness ?? 'opencode';
      return jsonResponse({
        models: [],
        source: 'fallback',
        effortLevels: EFFORTS,
        harness,
        supportsEffort: harness === 'claude',
      });
    }
    if (url === '/api/config') {
      return jsonResponse({
        master: {
          enabled: true,
          intervalMinutes: 5,
          idleMinutes: 10,
          autoReview: true,
          prompt: 'prod',
        },
        summary: {
          enabled: true,
          intervalMinutes: 360,
          windowMinutes: 360,
          prompt: 'summary prompt',
        },
        usage: { retentionDays: 90 },
        retention: { masterEventsDays: 90, cellSummariesDays: 90, requestArtifactsDays: 30, budgetAlertsDays: 400, notificationEventsDays: 400, spendCapOverridesDays: 400 },
        budget: { monthlyUsd: null, alertAtPercent: 80 },
        path: '/tmp/config.json',
        warnings: [],
      });
    }
    if (url.startsWith('/api/budgets/alerts/') && init?.method === 'POST') {
      const id = decodeURIComponent(
        url.slice('/api/budgets/alerts/'.length).split('/')[0] ?? '',
      );
      const index = budgetAlerts.findIndex((item) => item.id === id);
      const found = index >= 0 ? budgetAlerts.splice(index, 1)[0] : undefined;
      return jsonResponse({ ...found, acknowledgedAt: 99 });
    }
    if (url === '/api/budgets') {
      return jsonResponse({
        periodStart: Date.UTC(2026, 10, 1),
        periodEnd: Date.UTC(2026, 11, 1),
        alertAtPercent: 80,
        statuses: [],
        alerts: budgetAlerts,
        pauses: [],
      });
    }
    if (url === '/api/process') return jsonResponse(makeProcessResponse());
    if (url === '/api/requests/__master__/clarify') {
      return jsonResponse({
        started: true,
        active: false,
        transcript: [{ role: 'agent', kind: 'text', text: 'Master cycle: 1 prodded', ts: 1 }],
      });
    }
    if (url === '/api/requests/__master__/clarify/stream') {
      return jsonResponse({ active: false });
    }
    if (url.startsWith('/api/master/status')) {
      return jsonResponse({
        enabled: true,
        intervalMinutes: 5,
        running: false,
        nextRunAt: null,
        lastRunAt: null,
        lastResult: null,
      });
    }
    if (url.startsWith('/api/master/events')) return jsonResponse([]);
    if (url.startsWith('/api/summaries/status')) {
      return jsonResponse({
        enabled: true,
        intervalMinutes: 360,
        windowMinutes: 360,
        running: false,
        nextRunAt: null,
        lastRunAt: null,
        lastError: null,
      });
    }
    if (url.startsWith('/api/summaries/latest-per-cell')) return jsonResponse([]);
    if (url.startsWith('/api/summaries/latest')) return jsonResponse(null);
    if (url === '/api/summaries/feed' || url.startsWith('/api/summaries/feed?')) {
      return jsonResponse({ reports: feedReports, hasMore: false, nextCursor: null });
    }
    if (url.startsWith('/api/summaries')) return jsonResponse([]);
    if (url.startsWith('/api/usage')) return jsonResponse(makeUsageResponse());
    for (const candidate of requests) {
      const base = `/api/requests/${candidate.id}`;
      if (url === base) {
        const held = extra.rowGate?.(candidate.id);
        if (held) await held;
        return jsonResponse(candidate);
      }
      if (url === `${base}/clarify`) {
        return jsonResponse({ started: candidate.clarifyStarted, transcript });
      }
      if (url === `${base}/clarify/stream`) {
        return jsonResponse({ active: false });
      }
      if (url === `${base}/seen`) return jsonResponse(candidate);
    }
    if (url.startsWith('/api/requests?')) {
      const params = new URL(url, 'http://localhost').searchParams;
      if (params.get('view') === 'intake') {
        return jsonResponse(
          requests.filter((candidate) => candidate.state === 'clarify' && !candidate.clarifyStarted),
        );
      }
      const state = params.get('state');
      return jsonResponse(
        state === null ? [] : requests.filter((candidate) => candidate.state === state),
      );
    }
    return jsonResponse([]);
  });
  vi.stubGlobal('fetch', fetchMock);
  return fetchMock;
}

function terminalStatusPayload(sessions: number, alive = sessions) {
  return {
    available: true,
    cwd: '/tmp/terminal',
    sessions,
    alive,
    exited: sessions - alive,
    persistent: true,
  };
}

function installDeferredTerminalStatus(options: { abortable?: boolean } = {}) {
  const baseFetch = installFetch(makeRequest({ id: 'a', title: 'Terminal card' }));
  const pending: Array<{
    signal: AbortSignal | null | undefined;
    respond: (sessions: number, alive?: number) => void;
    fail: (error?: Error) => void;
  }> = [];
  const fetchMock = vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
    if (String(input) !== '/api/terminal') return baseFetch(input, init);
    return new Promise<Response>((resolve, reject) => {
      const signal = init?.signal;
      const fail = (error: Error = new Error('terminal status failed')) => reject(error);
      pending.push({
        signal,
        respond: (sessions, alive = sessions) =>
          resolve(jsonResponse(terminalStatusPayload(sessions, alive))),
        fail,
      });
      if (!options.abortable || !signal) return;
      const abort = () => fail(new DOMException('Aborted', 'AbortError'));
      if (signal.aborted) abort();
      else signal.addEventListener('abort', abort, { once: true });
    });
  });
  vi.stubGlobal('fetch', fetchMock);
  return { pending, fetchMock };
}

function latestRequests(fetchMock: ReturnType<typeof installFetch>): URLSearchParams[] {
  return fetchMock.mock.calls
    .map(([input]) => new URL(String(input), 'http://localhost'))
    .filter((url) => url.pathname === '/api/summaries/latest-per-cell')
    .map((url) => url.searchParams);
}

function feedRequests(fetchMock: ReturnType<typeof installFetch>): URLSearchParams[] {
  return fetchMock.mock.calls
    .map(([input]) => new URL(String(input), 'http://localhost'))
    .filter((url) => url.pathname === '/api/summaries/feed')
    .map((url) => url.searchParams);
}

/**
 * Wait for the scorecard page to finish its first load, then for the requested
 * empty state. A stuck page fails with the loading text still present instead
 * of as a bare text miss.
 */
async function expectScorecardsEmpty(text: string): Promise<void> {
  await screen.findByTestId('scorecards-page', undefined, {
    timeout: SCORECARDS_QUERY_TIMEOUT_MS,
  });
  await waitFor(
    () => expect(screen.queryByText(/Loading scorecards/)).not.toBeInTheDocument(),
    { timeout: SCORECARDS_QUERY_TIMEOUT_MS },
  );
  expect(
    await screen.findByText(text, undefined, { timeout: SCORECARDS_QUERY_TIMEOUT_MS }),
  ).toBeInTheDocument();
}

function appliedRangeLabel(since: number, until: number): string {
  const format = (value: number) =>
    new Date(value).toLocaleString(undefined, {
      dateStyle: 'medium',
      timeStyle: 'short',
    });
  return `Applied: ${format(since)} – ${format(until)} (local; the end minute is included)`;
}

/** The shell mounts only after the startup status probe answers. */
async function renderApp(): Promise<ReturnType<typeof render>> {
  const view = render(<App />);
  await screen.findByTestId('brand-title');
  return view;
}

describe('App', () => {
  beforeEach(() => {
    window.history.replaceState(null, '', '/');
  });

  it('restores the page from the URL', async () => {
    window.history.replaceState(null, '', '/?page=kb');
    installFetch(makeRequest({ id: 'a', title: 'Url card' }));

    await renderApp();

    expect(await screen.findByPlaceholderText('Search entries...')).toBeInTheDocument();
    expect(window.location.search).toContain('page=kb');
  });

  it('restores an open request from the URL', async () => {
    const request = makeRequest({ id: 'a', title: 'Url card', clarifyStarted: true });
    window.history.replaceState(null, '', '/?request=a');
    installFetch(request, [{ role: 'you', kind: 'text', text: 'hello', ts: 1 }]);

    await renderApp();

    expect(await screen.findByText('Finalize digest')).toBeInTheDocument();
    expect(window.location.search).toContain('request=a');
  });

  it('writes the current page to the URL', async () => {
    installFetch(makeRequest({ id: 'a', title: 'Url card' }));

    await renderApp();
    fireEvent.click(screen.getByText('Skills'));

    await waitFor(() => expect(window.location.search).toContain('page=skills'));
  });

  it('restores an open terminal panel after a reload', async () => {
    installFetch(makeRequest({ id: 'a', title: 'Terminal card' }));

    const first = await renderApp();
    fireEvent.click(await screen.findByRole('button', { name: 'Terminal: no sessions' }));
    expect(await screen.findByTestId('terminal-panel')).toBeInTheDocument();
    await waitFor(() => expect(readTerminalLayout().open).toBe(true));

    first.unmount();
    await renderApp();

    expect(await screen.findByTestId('terminal-panel')).toBeInTheDocument();
  });

  it('keeps a hidden terminal panel hidden after a reload', async () => {
    installFetch(makeRequest({ id: 'a', title: 'Terminal card' }));

    const first = await renderApp();
    fireEvent.click(await screen.findByRole('button', { name: 'Terminal: no sessions' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Hide terminal' }));
    await waitFor(() => expect(screen.queryByTestId('terminal-panel')).not.toBeInTheDocument());
    await waitFor(() => expect(readTerminalLayout().open).toBe(false));

    first.unmount();
    await renderApp();

    expect(await screen.findByRole('button', { name: 'Terminal: no sessions' })).toBeInTheDocument();
    expect(screen.queryByTestId('terminal-panel')).not.toBeInTheDocument();
  });

  it('shows an unavailable state for a restored panel when the terminal is unavailable', async () => {
    updateTerminalLayout({ open: true });
    const baseFetch = installFetch(makeRequest({ id: 'a', title: 'Terminal card' }));
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      if (String(input) === '/api/terminal') {
        return jsonResponse({
          available: false,
          cwd: '/tmp/terminal',
          sessions: 0,
          persistent: false,
          unavailableReason: 'daemon-unavailable',
        });
      }
      return baseFetch(input, init);
    });
    vi.stubGlobal('fetch', fetchMock);

    await renderApp();

    expect(await screen.findByTestId('terminal-unavailable')).toHaveAttribute(
      'data-reason',
      'daemon-unavailable',
    );
    expect(screen.queryByTestId('terminal-panel')).not.toBeInTheDocument();
    expect(screen.queryByTestId('nav-terminal')).not.toBeInTheDocument();
    expect(
      fetchMock.mock.calls.some(([url]) => String(url).startsWith('/api/terminals')),
    ).toBe(false);

    fireEvent.click(screen.getByRole('button', { name: 'Dismiss terminal unavailable' }));

    await waitFor(() =>
      expect(screen.queryByTestId('terminal-unavailable')).not.toBeInTheDocument(),
    );
    await waitFor(() => expect(readTerminalLayout().open).toBe(false));
  });

  it('hides a restored panel entirely when the terminal is disabled', async () => {
    updateTerminalLayout({ open: true });
    const baseFetch = installFetch(makeRequest({ id: 'a', title: 'Terminal card' }));
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      if (String(input) === '/api/terminal') {
        return jsonResponse({
          available: false,
          cwd: '/tmp/terminal',
          sessions: 0,
          persistent: false,
          unavailableReason: 'disabled',
        });
      }
      return baseFetch(input, init);
    });
    vi.stubGlobal('fetch', fetchMock);

    await renderApp();

    expect(await screen.findByText('Terminal card')).toBeInTheDocument();
    await waitFor(() =>
      expect(fetchMock.mock.calls.some(([url]) => String(url) === '/api/terminal')).toBe(true),
    );
    expect(screen.queryByTestId('terminal-unavailable')).not.toBeInTheDocument();
    expect(screen.queryByTestId('terminal-panel')).not.toBeInTheDocument();
    expect(screen.queryByTestId('nav-terminal')).not.toBeInTheDocument();
    expect(
      fetchMock.mock.calls.some(([url]) => String(url).startsWith('/api/terminals')),
    ).toBe(false);
    expect(readTerminalLayout().open).toBe(true);
  });

  it('keeps an unavailable terminal hidden when no layout was restored', async () => {
    const baseFetch = installFetch(makeRequest({ id: 'a', title: 'Terminal card' }));
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      if (String(input) === '/api/terminal') {
        return jsonResponse({
          available: false,
          cwd: '/tmp/terminal',
          sessions: 0,
          persistent: false,
        });
      }
      return baseFetch(input, init);
    });
    vi.stubGlobal('fetch', fetchMock);

    await renderApp();

    expect(await screen.findByText('Terminal card')).toBeInTheDocument();
    await waitFor(() =>
      expect(fetchMock.mock.calls.some(([url]) => String(url) === '/api/terminal')).toBe(true),
    );
    expect(screen.queryByTestId('terminal-unavailable')).not.toBeInTheDocument();
    expect(screen.queryByTestId('nav-terminal')).not.toBeInTheDocument();
  });

  it('keeps the terminal mounted through a failed status poll', async () => {
    installFetch(makeRequest({ id: 'a', title: 'Terminal card' }));

    await renderApp();
    fireEvent.click(await screen.findByRole('button', { name: 'Terminal: no sessions' }));
    expect(await screen.findByTestId('terminal-panel')).toHaveAttribute('data-persistent', 'true');

    vi.stubGlobal(
      'fetch',
      vi.fn(async () => {
        throw new Error('offline');
      }),
    );
    fireEvent.click(screen.getByRole('button', { name: 'Session changed' }));

    await waitFor(() => expect(screen.getByTestId('terminal-panel')).toBeInTheDocument());
    expect(screen.getByTestId('terminal-panel')).toHaveAttribute('data-persistent', 'true');
    expect(screen.getByRole('button', { name: 'Terminal: no sessions' })).toBeInTheDocument();
  });

  it('aborts a superseded terminal status poll and applies only the newest response', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    const { pending } = installDeferredTerminalStatus({ abortable: true });
    await renderApp();
    await waitForUi(() => expect(pending).toHaveLength(1));
    await act(async () => {
      pending[0]?.respond(1);
      await Promise.resolve();
    });
    const button = await waitForUi(() => screen.getByTestId('nav-terminal'));
    await waitForUi(() => expect(button).toHaveTextContent('Terminal (1)'));

    await act(async () => {
      await vi.advanceTimersByTimeAsync(15_000);
    });
    await waitForUi(() => expect(pending).toHaveLength(2));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(15_000);
    });
    await waitForUi(() => expect(pending).toHaveLength(3));

    expect(pending[1]?.signal?.aborted).toBe(true);
    expect(pending[2]?.signal?.aborted).toBe(false);
    await act(async () => {
      await Promise.resolve();
    });
    expect(button).toHaveTextContent('Terminal (1)');

    await act(async () => {
      pending[2]?.respond(2);
      await Promise.resolve();
    });
    await waitForUi(() => expect(button).toHaveTextContent('Terminal (2)'));
    expect(pending[0]?.signal?.aborted).toBe(false);
  }, APP_TEST_TIMEOUT_MS);

  it('aborts a pending poll on refresh and ignores late or failed stale responses', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    const { pending } = installDeferredTerminalStatus({ abortable: false });
    await renderApp();
    await waitForUi(() => expect(pending).toHaveLength(1));
    await act(async () => {
      pending[0]?.respond(1);
      await Promise.resolve();
    });
    const button = await waitForUi(() => screen.getByTestId('nav-terminal'));
    await waitForUi(() => expect(button).toHaveTextContent('Terminal (1)'));
    fireEvent.click(button);
    await waitForUi(() => expect(screen.getByTestId('terminal-panel')).toBeInTheDocument());

    await act(async () => {
      await vi.advanceTimersByTimeAsync(15_000);
    });
    await waitForUi(() => expect(pending).toHaveLength(2));
    fireEvent.click(screen.getByRole('button', { name: 'Session changed' }));
    await waitForUi(() => expect(pending).toHaveLength(3));
    expect(pending[1]?.signal?.aborted).toBe(true);
    expect(pending[2]?.signal?.aborted).toBe(false);

    await act(async () => {
      pending[1]?.respond(7);
      await Promise.resolve();
    });
    expect(button).toHaveTextContent('Terminal (1)');

    await act(async () => {
      pending[2]?.respond(2);
      await Promise.resolve();
    });
    await waitForUi(() => expect(button).toHaveTextContent('Terminal (2)'));

    await act(async () => {
      await vi.advanceTimersByTimeAsync(15_000);
    });
    await waitForUi(() => expect(pending).toHaveLength(4));
    await act(async () => {
      pending[3]?.fail(new Error('offline'));
      await Promise.resolve();
    });
    expect(button).toHaveTextContent('Terminal (2)');
    expect(button).toHaveAttribute('aria-label', 'Terminal: 2 live');
  }, APP_TEST_TIMEOUT_MS);

  it('aborts an in-flight poll on unmount and ignores its late completion', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    const { pending } = installDeferredTerminalStatus({ abortable: false });
    const view = await renderApp();
    await waitForUi(() => expect(pending).toHaveLength(1));
    await act(async () => {
      pending[0]?.respond(1);
      await Promise.resolve();
    });
    await waitForUi(() => expect(screen.getByTestId('nav-terminal')).toHaveTextContent('Terminal (1)'));

    await act(async () => {
      await vi.advanceTimersByTimeAsync(15_000);
    });
    await waitForUi(() => expect(pending).toHaveLength(2));
    view.unmount();
    expect(pending[1]?.signal?.aborted).toBe(true);
    await act(async () => {
      pending[1]?.respond(5);
      await Promise.resolve();
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(30_000);
    });
    expect(pending).toHaveLength(2);
  }, APP_TEST_TIMEOUT_MS);

  it('names live and exited sessions in the terminal badge and refreshes on change', async () => {
    const baseFetch = installFetch(makeRequest({ id: 'a', title: 'Terminal card' }));
    let status = { available: true, cwd: '/tmp/terminal', sessions: 3, alive: 2, exited: 1 };
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        if (String(input) === '/api/terminal') return jsonResponse(status);
        return baseFetch(input, init);
      }),
    );

    await renderApp();
    const button = await screen.findByTestId('nav-terminal');
    await waitFor(() => expect(button).toHaveTextContent('Terminal (2 live, 1 exited)'));
    expect(button).toHaveAttribute('aria-label', 'Terminal: 2 live, 1 exited');
    expect(button).toHaveAttribute('title', 'Terminal: 2 live, 1 exited');

    fireEvent.click(button);
    status = { available: true, cwd: '/tmp/terminal', sessions: 2, alive: 2, exited: 0 };
    fireEvent.click(await screen.findByRole('button', { name: 'Session changed' }));

    await waitFor(() => expect(button).toHaveTextContent('Terminal (2)'));
    expect(button).toHaveAttribute('aria-label', 'Terminal: 2 live');
  });

  it('hides the terminal action when the status reports unavailable', async () => {
    installFetch(makeRequest({ id: 'a', title: 'Terminal card' }));

    await renderApp();
    fireEvent.click(await screen.findByRole('button', { name: 'Terminal: no sessions' }));
    expect(await screen.findByTestId('terminal-panel')).toBeInTheDocument();

    vi.stubGlobal(
      'fetch',
      vi.fn(async () => jsonResponse({ available: false, cwd: '/tmp/terminal', sessions: 0 })),
    );
    fireEvent.click(screen.getByRole('button', { name: 'Session changed' }));

    await waitFor(() => expect(screen.queryByTestId('terminal-panel')).not.toBeInTheDocument());
    await waitFor(() =>
      expect(screen.queryByRole('button', { name: 'Terminal: no sessions' })).not.toBeInTheDocument(),
    );
  });

  it('shows the request cell harness in the drawer', async () => {
    const process = makeProcessResponse();
    const cell: CellDetail = {
      id: 'c1',
      name: 'Open cell',
      masterEnabled: true,
      masterIntervalMinutes: null,
      maxConcurrent: 3,
      harness: 'opencode',
      model: null,
      effort: null,
      monthlyBudgetUsd: null,
    pauseOnExceeded: false,
    pauseOnUnknownCost: false,
      autocompactPercent: 80,
      turnTimeoutMs: null,
      process: { version: process.version, segments: process.segments },
      createdAt: 1,
    };
    const request = makeRequest({ id: 'req-cell', title: 'Cell card', cellId: cell.id });
    const fetchMock = installFetch(request, [], [cell]);

    await renderApp();
    fireEvent.click(await screen.findByText('Cell card'));

    expect(await screen.findByText('harness: OpenCode (cell Open cell)')).toBeInTheDocument();
    await waitFor(() =>
      expect(
        fetchMock.mock.calls.some(([url]) => String(url) === '/api/models?cellId=c1'),
      ).toBe(true),
    );
  });

  it('keeps one chat thread across workflow segments', async () => {
    const request = makeRequest({
      id: 'a',
      title: 'Dispatch card',
      state: 'dispatch',
      clarifyStarted: true,
    });
    installFetch(request);

    await renderApp();
    fireEvent.click(await screen.findByText('Dispatch card', undefined, { timeout: ASYNC_TIMEOUT_MS }));

    expect(await screen.findByText('Finalize digest', undefined, { timeout: ASYNC_TIMEOUT_MS })).toBeInTheDocument();
    expect(await screen.findByTestId('request-harness-terminal')).toBeInTheDocument();
  }, APP_TEST_TIMEOUT_MS);

  it('shows the request usage card in the drawer', async () => {
    const request = makeRequest({ id: 'a', title: 'Metered card', clarifyStarted: true });
    installFetch(request);

    await renderApp();
    fireEvent.click(await screen.findByText('Metered card', undefined, { timeout: ASYNC_TIMEOUT_MS }));

    expect(await screen.findByText('Unpriced', undefined, { timeout: ASYNC_TIMEOUT_MS })).toBeInTheDocument();
    expect((await screen.findAllByText('≈ $0.0160', undefined, { timeout: ASYNC_TIMEOUT_MS })).length).toBeGreaterThan(0);
    const card = await screen.findByTestId('request-usage-card', undefined, {
      timeout: ASYNC_TIMEOUT_MS,
    });
    expect(within(card).getByText('10 / 5')).toBeInTheDocument();
    expect(within(card).getByText('7.4%')).toBeInTheDocument();
  }, APP_TEST_TIMEOUT_MS);

  it('opens the drawer fresh when another request is selected', async () => {
    const alpha = makeRequest({ id: 'req-1', title: 'Alpha card' });
    const beta = makeRequest({ id: 'req-2', title: 'Beta card' });
    installFetch(alpha, [], [], [], [], { requests: [beta] });

    await renderApp();
    fireEvent.click(await screen.findByText('Alpha card', undefined, { timeout: ASYNC_TIMEOUT_MS }));
    const title = await screen.findByDisplayValue('Alpha card', undefined, {
      timeout: ASYNC_TIMEOUT_MS,
    });
    fireEvent.change(title, { target: { value: 'Unsaved alpha edit' } });
    fireEvent.click(screen.getByRole('button', { name: 'Drop' }));
    expect(screen.getByRole('button', { name: 'Confirm?' })).toBeInTheDocument();

    fireEvent.click(await screen.findByText('Beta card', undefined, { timeout: ASYNC_TIMEOUT_MS }));

    expect(await screen.findByDisplayValue('Beta card', undefined, { timeout: ASYNC_TIMEOUT_MS })).toBeInTheDocument();
    expect(screen.queryByDisplayValue('Unsaved alpha edit')).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Confirm?' })).not.toBeInTheDocument();
  }, APP_TEST_TIMEOUT_MS);

  it('drops a late row response for the previous drawer request', async () => {
    const alpha = makeRequest({ id: 'req-1', title: 'Alpha card' });
    const beta = makeRequest({ id: 'req-2', title: 'Beta card' });
    let releaseAlpha!: () => void;
    const alphaGate = new Promise<void>((resolve) => {
      releaseAlpha = resolve;
    });
    installFetch(alpha, [], [], [], [], {
      requests: [beta],
      rowGate: (id) => (id === 'req-1' ? alphaGate : undefined),
    });

    await renderApp();
    fireEvent.click(await screen.findByText('Alpha card', undefined, { timeout: ASYNC_TIMEOUT_MS }));
    expect(
      await screen.findByTestId('request-detail', undefined, { timeout: ASYNC_TIMEOUT_MS }),
    ).toBeInTheDocument();

    fireEvent.click(await screen.findByText('Beta card', undefined, { timeout: ASYNC_TIMEOUT_MS }));
    expect(await screen.findByDisplayValue('Beta card', undefined, { timeout: ASYNC_TIMEOUT_MS })).toBeInTheDocument();

    await act(async () => {
      releaseAlpha();
      await Promise.resolve();
    });
    expect(screen.getByDisplayValue('Beta card')).toBeInTheDocument();
    expect(screen.queryByDisplayValue('Alpha card')).not.toBeInTheDocument();
  }, APP_TEST_TIMEOUT_MS);

  it('opens the cell master detail from the sidebar', async () => {
    installFetch(makeRequest({ id: 'a', title: 'Url card' }), [], [makeCell()]);

    await renderApp();
    fireEvent.click(await screen.findByRole('button', { name: 'Alpha' }, { timeout: ASYNC_TIMEOUT_MS }));
    fireEvent.click(await screen.findByRole('button', { name: 'Cell master' }, { timeout: ASYNC_TIMEOUT_MS }));

    expect(await screen.findByText('Alpha · process automation', undefined, { timeout: ASYNC_TIMEOUT_MS })).toBeInTheDocument();
    // The header renders before the drawer's parallel loads resolve.
    await waitFor(
      () => expect(screen.queryByText(/Loading master/)).not.toBeInTheDocument(),
      { timeout: ASYNC_TIMEOUT_MS },
    );
    expect(screen.getByText('Cron loop')).toBeInTheDocument();
    expect(window.location.search).toContain('cell=c1');
    expect(window.location.search).toContain('master=1');
  }, APP_TEST_TIMEOUT_MS);

  it('does not open a master for all cells', async () => {
    window.history.replaceState(null, '', '/?master=1');
    installFetch(makeRequest({ id: 'a', title: 'Url card' }));

    await renderApp();

    expect(await screen.findByText('All cells')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Cell master' })).not.toBeInTheDocument();
    expect(screen.queryByText('Process automation')).not.toBeInTheDocument();
    expect(window.location.search).not.toContain('master=1');
  });

  it('treats an empty cell param as all cells', async () => {
    window.history.replaceState(null, '', '/?cell=');
    installFetch(makeRequest({ id: 'a', title: 'Url card' }));

    await renderApp();

    expect(await screen.findByText('All cells')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Cell master' })).not.toBeInTheDocument();
    await waitFor(
      () => expect(new URLSearchParams(window.location.search).has('cell')).toBe(false),
      { timeout: ASYNC_TIMEOUT_MS },
    );
  }, APP_TEST_TIMEOUT_MS);

  it('treats a whitespace-only cell param as all cells', async () => {
    window.history.replaceState(null, '', '/?cell=%20');
    installFetch(makeRequest({ id: 'a', title: 'Url card' }));

    await renderApp();

    expect(await screen.findByText('All cells')).toBeInTheDocument();
    await waitFor(
      () => expect(new URLSearchParams(window.location.search).has('cell')).toBe(false),
      { timeout: ASYNC_TIMEOUT_MS },
    );
  }, APP_TEST_TIMEOUT_MS);

  it('does not open a master from an empty cell and master param', async () => {
    window.history.replaceState(null, '', '/?cell=&master=1');
    installFetch(makeRequest({ id: 'a', title: 'Url card' }), [], [makeCell()]);

    await renderApp();

    expect(await screen.findByText('All cells')).toBeInTheDocument();
    expect(screen.queryByTestId('master-detail')).not.toBeInTheDocument();
    await waitFor(
      () => {
        const params = new URLSearchParams(window.location.search);
        expect(params.has('cell')).toBe(false);
        expect(params.has('master')).toBe(false);
      },
      { timeout: ASYNC_TIMEOUT_MS },
    );

    fireEvent.click(await screen.findByRole('button', { name: 'Alpha' }));
    expect(screen.queryByTestId('master-detail')).not.toBeInTheDocument();
  }, APP_TEST_TIMEOUT_MS);

  it('shows all-cell Scorecards for an empty cell param', async () => {
    window.history.replaceState(null, '', '/?page=scorecards&cell=');
    installFetch(makeRequest({ id: 'a', title: 'Url card' }), [], [makeCell()]);

    await renderApp();

    expect(
      await screen.findByRole('heading', { name: 'Scorecards' }, { timeout: ASYNC_TIMEOUT_MS }),
    ).toBeInTheDocument();
    expect(
      await screen.findByRole('button', { name: 'Grouped' }, { timeout: ASYNC_TIMEOUT_MS }),
    ).toBeInTheDocument();
    expect(screen.queryByText('This cell no longer exists')).not.toBeInTheDocument();
    await waitFor(
      () => expect(new URLSearchParams(window.location.search).has('cell')).toBe(false),
      { timeout: ASYNC_TIMEOUT_MS },
    );
  }, APP_TEST_TIMEOUT_MS);

  it('drops an empty cell and its segment scope on Usage', async () => {
    window.history.replaceState(null, '', '/?page=usage&cell=&segment=review');
    installFetch(makeRequest({ id: 'a', title: 'Url card' }), [], [makeCell()]);

    await renderApp();

    expect(
      await screen.findByText('Cost over time', undefined, { timeout: ASYNC_TIMEOUT_MS }),
    ).toBeInTheDocument();
    expect(screen.getByLabelText('Filter usage by cell')).toHaveValue('');
    expect(
      screen.queryByLabelText('Filter usage by process segment'),
    ).not.toBeInTheDocument();
    await waitFor(
      () => {
        const params = new URLSearchParams(window.location.search);
        expect(params.has('cell')).toBe(false);
        expect(params.has('segment')).toBe(false);
      },
      { timeout: ASYNC_TIMEOUT_MS },
    );
  }, APP_TEST_TIMEOUT_MS);

  it('keeps the empty model scope while dropping an empty cell param', async () => {
    window.history.replaceState(null, '', '/?page=usage&cell=&model=');
    installFetch(makeRequest({ id: 'a', title: 'Url card' }), [], [makeCell()]);

    await renderApp();

    expect(
      await screen.findByText('Cost over time', undefined, { timeout: ASYNC_TIMEOUT_MS }),
    ).toBeInTheDocument();
    expect(screen.getByLabelText('Filter usage by cell')).toHaveValue('');
    await waitFor(
      () => {
        const params = new URLSearchParams(window.location.search);
        expect(params.has('cell')).toBe(false);
        expect(params.get('model')).toBe('');
      },
      { timeout: ASYNC_TIMEOUT_MS },
    );
  }, APP_TEST_TIMEOUT_MS);

  it('opens the cell policy from the cell master drawer', async () => {
    window.history.replaceState(null, '', '/?cell=c1&master=1');
    const process = makeProcessResponse();
    const cell: CellDetail = {
      id: 'c1',
      name: 'Alpha',
      masterEnabled: true,
      masterIntervalMinutes: 3,
      maxConcurrent: 3,
      harness: null,
      model: null,
      effort: null,
      monthlyBudgetUsd: null,
    pauseOnExceeded: false,
    pauseOnUnknownCost: false,
      autocompactPercent: 80,
      turnTimeoutMs: null,
      process: {
        version: process.version,
        segments: process.segments.map((segment) =>
          segment.id === 'plan' ? { ...segment, purpose: 'Drawer plan purpose' } : segment,
        ),
      },
      createdAt: 1,
    };
    installFetch(makeRequest({ id: 'a', title: 'Url card' }), [], [cell]);

    await renderApp();
    expect(await screen.findByText('Alpha · process automation', undefined, { timeout: ASYNC_TIMEOUT_MS })).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Configure' }));

    expect(await screen.findByText('Edit cell', undefined, { timeout: ASYNC_TIMEOUT_MS })).toBeInTheDocument();
    expect((await screen.findAllByText('Drawer plan purpose', undefined, { timeout: ASYNC_TIMEOUT_MS })).length).toBeGreaterThan(0);
    expect(screen.queryByText('GLOBAL PROCESS TEMPLATE')).not.toBeInTheDocument();
  }, APP_TEST_TIMEOUT_MS);

  it('opens the usage page and records it in the URL', async () => {
    installFetch(makeRequest({ id: 'a', title: 'Url card' }));

    await renderApp();
    fireEvent.click(screen.getByText('Usage'));

    expect(await screen.findByText('Cost over time')).toBeInTheDocument();
    expect(window.location.search).toContain('page=usage');
  });

  it('restores the Usage cell and segment scopes and clears the segment when the cell changes', async () => {
    const cells = [makeCell('c1', 'Alpha'), makeCell('c2', 'Beta')];
    const usageUrls: string[] = [];
    const baseFetch = installFetch(makeRequest({ id: 'a', title: 'Scope card' }), [], cells);
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        if (url.startsWith('/api/usage')) usageUrls.push(url);
        return baseFetch(input, init);
      }),
    );
    window.history.replaceState(null, '', '/?page=usage&cell=c1&segment=review');

    await renderApp();

    const segmentSelect = await screen.findByLabelText(
      'Filter usage by process segment',
      undefined,
      { timeout: ASYNC_TIMEOUT_MS },
    );
    await waitFor(
      () => expect(screen.getByLabelText('Filter usage by cell')).toHaveValue('c1'),
      { timeout: ASYNC_TIMEOUT_MS },
    );
    expect(segmentSelect).toHaveValue('review');
    await waitFor(
      () =>
        expect(
          usageUrls.some((url) => url.includes('cellId=c1') && url.includes('segment=review')),
        ).toBe(true),
      { timeout: ASYNC_TIMEOUT_MS },
    );
    expect(window.location.search).toContain('segment=review');

    fireEvent.change(screen.getByLabelText('Filter usage by cell'), {
      target: { value: 'c2' },
    });

    await waitFor(
      () => expect(screen.getByLabelText('Filter usage by process segment')).toHaveValue(''),
      { timeout: ASYNC_TIMEOUT_MS },
    );
    await waitFor(
      () => {
        const last = usageUrls.at(-1) ?? '';
        expect(last).toContain('cellId=c2');
        expect(last).not.toContain('segment=');
      },
      { timeout: ASYNC_TIMEOUT_MS },
    );
    expect(window.location.search).not.toContain('segment=');
  }, APP_TEST_TIMEOUT_MS);

  it('opens the request drawer from a Top requests row and preserves the Usage scope', async () => {
    const cells = [makeCell('c1', 'Alpha')];
    const usageUrls: string[] = [];
    const baseFetch = installFetch(makeRequest(), [], cells);
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        if (url.startsWith('/api/usage')) usageUrls.push(url);
        return baseFetch(input, init);
      }),
    );
    window.history.replaceState(null, '', '/?page=usage&cell=c1&segment=review&model=model-a');

    await renderApp();

    await screen.findByLabelText('Filter usage by process segment', undefined, {
      timeout: ASYNC_TIMEOUT_MS,
    });
    const scopedBefore = usageUrls.filter(
      (url) => url.includes('cellId=c1') && url.includes('segment=review'),
    ).length;

    fireEvent.click(
      await screen.findByRole(
        'button',
        { name: 'Open request A request' },
        { timeout: ASYNC_TIMEOUT_MS },
      ),
    );

    expect(
      await screen.findByTestId('request-detail', undefined, { timeout: ASYNC_TIMEOUT_MS }),
    ).toBeInTheDocument();
    await waitFor(() => expect(window.location.search).toContain('request=req-1'), {
      timeout: ASYNC_TIMEOUT_MS,
    });
    const params = new URLSearchParams(window.location.search);
    expect(params.get('page')).toBe('usage');
    expect(params.get('cell')).toBe('c1');
    expect(params.get('segment')).toBe('review');
    expect(params.get('model')).toBe('model-a');
    expect(params.get('request')).toBe('req-1');
    expect(
      usageUrls.filter(
        (url) => url.includes('cellId=c1') && url.includes('segment=review'),
      ).length,
    ).toBe(scopedBefore);

    fireEvent.click(screen.getByRole('button', { name: 'Close drawer' }));
    await waitFor(() => expect(window.location.search).not.toContain('request='), {
      timeout: ASYNC_TIMEOUT_MS,
    });
    const closed = new URLSearchParams(window.location.search);
    expect(closed.get('page')).toBe('usage');
    expect(closed.get('cell')).toBe('c1');
    expect(closed.get('segment')).toBe('review');
    expect(closed.get('model')).toBe('model-a');
    expect(screen.queryByTestId('request-detail')).not.toBeInTheDocument();
  }, APP_TEST_TIMEOUT_MS);

  it('refreshes the Usage breakdown after the drawer closes without resetting the scope', async () => {
    const cells = [makeCell('c1', 'Alpha')];
    const baseUsage = makeScopedUsageResponse();
    const renamedUsage = {
      ...baseUsage,
      byRequest: baseUsage.byRequest.map((row) => ({ ...row, label: 'Renamed request' })),
    };
    const scopedUrls: string[] = [];
    const baseFetch = installFetch(makeRequest(), [], cells);
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        if (url.startsWith('/api/usage') && !url.includes('requestId=')) {
          scopedUrls.push(url);
          return jsonResponse(scopedUrls.length >= 3 ? renamedUsage : baseUsage);
        }
        return baseFetch(input, init);
      }),
    );
    window.history.replaceState(null, '', '/?page=usage&cell=c1&segment=review');

    render(<App />);

    fireEvent.click(
      await screen.findByRole(
        'button',
        { name: 'Open request A request' },
        { timeout: ASYNC_TIMEOUT_MS },
      ),
    );
    expect(scopedUrls).toHaveLength(1);

    fireEvent.click(screen.getByRole('button', { name: '24h' }));
    await waitFor(() => expect(scopedUrls).toHaveLength(2), { timeout: ASYNC_TIMEOUT_MS });
    expect(scopedUrls[1]).toContain('cellId=c1');
    expect(scopedUrls[1]).toContain('segment=review');
    expect(scopedUrls[1]).toContain('bucket=hour');

    fireEvent.click(screen.getByRole('button', { name: 'Open request A request' }));
    expect(
      await screen.findByTestId('request-detail', undefined, { timeout: ASYNC_TIMEOUT_MS }),
    ).toBeInTheDocument();
    await waitFor(() => expect(window.location.search).toContain('request=req-1'), {
      timeout: ASYNC_TIMEOUT_MS,
    });
    expect(scopedUrls).toHaveLength(2);

    fireEvent.click(screen.getByRole('button', { name: 'Close drawer' }));

    expect(
      await screen.findByRole(
        'button',
        { name: 'Open request Renamed request' },
        { timeout: ASYNC_TIMEOUT_MS },
      ),
    ).toBeInTheDocument();
    expect(scopedUrls).toHaveLength(3);
    expect(scopedUrls[2]).toContain('cellId=c1');
    expect(scopedUrls[2]).toContain('segment=review');
    expect(scopedUrls[2]).toContain('bucket=hour');
    const params = new URLSearchParams(window.location.search);
    expect(params.get('page')).toBe('usage');
    expect(params.get('cell')).toBe('c1');
    expect(params.get('segment')).toBe('review');
    expect(params.get('request')).toBeNull();
  }, APP_TEST_TIMEOUT_MS);

  it('refreshes the Usage breakdown when browser back closes the drawer', async () => {
    const cells = [makeCell('c1', 'Alpha')];
    const scopedUrls: string[] = [];
    const baseFetch = installFetch(makeRequest(), [], cells);
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        if (url.startsWith('/api/usage') && !url.includes('requestId=')) {
          scopedUrls.push(url);
          return jsonResponse(makeScopedUsageResponse());
        }
        return baseFetch(input, init);
      }),
    );
    window.history.replaceState(
      null,
      '',
      '/?page=usage&cell=c1&segment=review&request=req-1',
    );

    render(<App />);

    expect(
      await screen.findByTestId('request-detail', undefined, { timeout: ASYNC_TIMEOUT_MS }),
    ).toBeInTheDocument();
    await screen.findByRole(
      'button',
      { name: 'Open request A request' },
      { timeout: ASYNC_TIMEOUT_MS },
    );
    expect(scopedUrls).toHaveLength(1);

    window.history.replaceState(null, '', '/?page=usage&cell=c1&segment=review');
    window.dispatchEvent(new PopStateEvent('popstate'));

    await waitFor(
      () => expect(screen.queryByTestId('request-detail')).not.toBeInTheDocument(),
      { timeout: ASYNC_TIMEOUT_MS },
    );
    await waitFor(() => expect(scopedUrls).toHaveLength(2), { timeout: ASYNC_TIMEOUT_MS });
    expect(scopedUrls[1]).toContain('cellId=c1');
    expect(scopedUrls[1]).toContain('segment=review');
    const params = new URLSearchParams(window.location.search);
    expect(params.get('page')).toBe('usage');
    expect(params.get('cell')).toBe('c1');
    expect(params.get('segment')).toBe('review');
    expect(params.get('request')).toBeNull();
  }, APP_TEST_TIMEOUT_MS);

  it('restores a scoped Usage page and the request drawer from one URL', async () => {
    installFetch(makeRequest(), [], [makeCell('c1', 'Alpha')]);
    window.history.replaceState(
      null,
      '',
      '/?page=usage&cell=c1&segment=review&request=req-1',
    );

    await renderApp();

    expect(
      await screen.findByTestId('request-detail', undefined, { timeout: ASYNC_TIMEOUT_MS }),
    ).toBeInTheDocument();
    expect(
      await screen.findByTestId('request-title', undefined, { timeout: ASYNC_TIMEOUT_MS }),
    ).toHaveTextContent('A request');
    await waitFor(
      () => {
        expect(screen.getByLabelText('Filter usage by cell')).toHaveValue('c1');
        expect(screen.getByLabelText('Filter usage by process segment')).toHaveValue('review');
      },
      { timeout: ASYNC_TIMEOUT_MS },
    );
    expect(window.location.search).toContain('request=req-1');
  }, APP_TEST_TIMEOUT_MS);

  it('scopes Usage to a cell from a breakdown row and records it in the URL', async () => {
    const cells = [makeCell('c1', 'Alpha')];
    const usageUrls = installScopedUsage(cells);
    window.history.replaceState(null, '', '/?page=usage');

    await renderApp();

    fireEvent.click(
      await screen.findByRole(
        'button',
        { name: 'Scope usage to Alpha' },
        { timeout: ASYNC_TIMEOUT_MS },
      ),
    );

    await waitFor(() => expect(window.location.search).toContain('cell=c1'), {
      timeout: ASYNC_TIMEOUT_MS,
    });
    expect(window.location.search).not.toContain('segment=');
    await waitFor(
      () =>
        expect(
          usageUrls.some((url) => url.includes('cellId=c1') && !url.includes('segment=')),
        ).toBe(true),
      { timeout: ASYNC_TIMEOUT_MS },
    );
  }, APP_TEST_TIMEOUT_MS);

  it('scopes Usage to a cell and segment from a breakdown row', async () => {
    const cells = [makeCell('c1', 'Alpha')];
    const usageUrls = installScopedUsage(cells);
    window.history.replaceState(null, '', '/?page=usage');

    await renderApp();

    fireEvent.click(
      await screen.findByRole(
        'button',
        { name: 'Scope usage to Alpha · Implement' },
        { timeout: ASYNC_TIMEOUT_MS },
      ),
    );

    await waitFor(
      () => {
        expect(window.location.search).toContain('cell=c1');
        expect(window.location.search).toContain('segment=implement');
      },
      { timeout: ASYNC_TIMEOUT_MS },
    );
    await waitFor(
      () =>
        expect(
          usageUrls.some(
            (url) => url.includes('cellId=c1') && url.includes('segment=implement'),
          ),
        ).toBe(true),
      { timeout: ASYNC_TIMEOUT_MS },
    );
  }, APP_TEST_TIMEOUT_MS);

  it('clears the Usage segment when its cell row is clicked', async () => {
    const cells = [makeCell('c1', 'Alpha')];
    const usageUrls = installScopedUsage(cells);
    window.history.replaceState(null, '', '/?page=usage&cell=c1&segment=review');

    await renderApp();

    await screen.findByLabelText('Filter usage by process segment', undefined, {
      timeout: ASYNC_TIMEOUT_MS,
    });
    fireEvent.click(
      await screen.findByRole(
        'button',
        { name: 'Scope usage to Alpha' },
        { timeout: ASYNC_TIMEOUT_MS },
      ),
    );

    await waitFor(() => expect(window.location.search).not.toContain('segment='), {
      timeout: ASYNC_TIMEOUT_MS,
    });
    await waitFor(
      () =>
        expect(
          usageUrls.some((url) => url.includes('cellId=c1') && !url.includes('segment=')),
        ).toBe(true),
      { timeout: ASYNC_TIMEOUT_MS },
    );
  }, APP_TEST_TIMEOUT_MS);

  it('restores and clears a Usage model scope', async () => {
    const cells = [makeCell('c1', 'Alpha')];
    const usageUrls: string[] = [];
    const baseFetch = installFetch(makeRequest(), [], cells);
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        if (url.startsWith('/api/usage')) usageUrls.push(url);
        return baseFetch(input, init);
      }),
    );
    window.history.replaceState(null, '', '/?page=usage&model=model-a');

    render(<App />);

    expect(
      await screen.findByTestId('usage-scope', undefined, { timeout: ASYNC_TIMEOUT_MS }),
    ).toHaveTextContent('model model-a');
    await waitFor(
      () => expect(usageUrls.some((url) => url.includes('model=model-a'))).toBe(true),
      { timeout: ASYNC_TIMEOUT_MS },
    );
    expect(new URLSearchParams(window.location.search).get('model')).toBe('model-a');

    fireEvent.click(screen.getByRole('button', { name: 'Clear model filter' }));

    await waitFor(
      () => expect(new URLSearchParams(window.location.search).has('model')).toBe(false),
      { timeout: ASYNC_TIMEOUT_MS },
    );
    await waitFor(
      () => expect(usageUrls.at(-1) ?? '').not.toContain('model='),
      { timeout: ASYNC_TIMEOUT_MS },
    );
  }, APP_TEST_TIMEOUT_MS);

  it('restores the unknown model scope from an empty model query', async () => {
    const cells = [makeCell('c1', 'Alpha')];
    const usageUrls: string[] = [];
    const baseFetch = installFetch(makeRequest(), [], cells);
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        if (url.startsWith('/api/usage')) usageUrls.push(url);
        return baseFetch(input, init);
      }),
    );
    window.history.replaceState(null, '', '/?page=usage&model=');

    render(<App />);

    expect(
      await screen.findByTestId('usage-scope', undefined, { timeout: ASYNC_TIMEOUT_MS }),
    ).toHaveTextContent('model Unknown model');
    const params = new URLSearchParams(window.location.search);
    expect(params.has('model')).toBe(true);
    expect(params.get('model')).toBe('');
    await waitFor(
      () => expect(usageUrls.some((url) => url.includes('model='))).toBe(true),
      { timeout: ASYNC_TIMEOUT_MS },
    );

    fireEvent.click(screen.getByRole('button', { name: 'Clear model filter' }));
    await waitFor(
      () => expect(new URLSearchParams(window.location.search).has('model')).toBe(false),
      { timeout: ASYNC_TIMEOUT_MS },
    );
  }, APP_TEST_TIMEOUT_MS);

  it('keeps the Usage model scope when the cell changes', async () => {
    const cells = [makeCell('c1', 'Alpha'), makeCell('c2', 'Beta')];
    const usageUrls: string[] = [];
    const baseFetch = installFetch(makeRequest(), [], cells);
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        if (url.startsWith('/api/usage')) usageUrls.push(url);
        return baseFetch(input, init);
      }),
    );
    window.history.replaceState(null, '', '/?page=usage&cell=c1&model=model-a');

    render(<App />);

    await waitFor(
      () =>
        expect(screen.getByLabelText('Filter usage by cell')).toHaveValue('c1'),
      { timeout: ASYNC_TIMEOUT_MS },
    );
    await waitFor(
      () =>
        expect(
          usageUrls.some((url) => url.includes('cellId=c1') && url.includes('model=model-a')),
        ).toBe(true),
      { timeout: ASYNC_TIMEOUT_MS },
    );

    fireEvent.change(screen.getByLabelText('Filter usage by cell'), {
      target: { value: 'c2' },
    });

    await waitFor(
      () => {
        const last = usageUrls.at(-1) ?? '';
        expect(last).toContain('cellId=c2');
        expect(last).toContain('model=model-a');
      },
      { timeout: ASYNC_TIMEOUT_MS },
    );
    expect(new URLSearchParams(window.location.search).get('model')).toBe('model-a');
  }, APP_TEST_TIMEOUT_MS);

  it('drops the Usage model scope when navigating away', async () => {
    const cells = [makeCell('c1', 'Alpha')];
    installFetch(makeRequest(), [], cells);
    window.history.replaceState(null, '', '/?page=usage&model=model-a');

    render(<App />);

    await screen.findByTestId('usage-scope', undefined, { timeout: ASYNC_TIMEOUT_MS });
    fireEvent.click(screen.getByTestId('nav-floor'));

    await waitFor(
      () => expect(new URLSearchParams(window.location.search).has('model')).toBe(false),
      { timeout: ASYNC_TIMEOUT_MS },
    );
  }, APP_TEST_TIMEOUT_MS);

  it('drops an invalid Usage segment from the URL', async () => {
    const cells = [makeCell('c1', 'Alpha')];
    installFetch(makeRequest({ id: 'a', title: 'Bad segment' }), [], cells);
    window.history.replaceState(null, '', '/?page=usage&cell=c1&segment=bogus');

    await renderApp();

    expect(
      await screen.findByText('Tokens over time', undefined, { timeout: ASYNC_TIMEOUT_MS }),
    ).toBeInTheDocument();
    expect(screen.getByLabelText('Filter usage by process segment')).toHaveValue('');
    await waitFor(() => expect(window.location.search).not.toContain('segment='), {
      timeout: ASYNC_TIMEOUT_MS,
    });
  }, APP_TEST_TIMEOUT_MS);

  it('opens the scorecards page and records it in the URL', async () => {
    installFetch(makeRequest({ id: 'a', title: 'Url card' }));

    await renderApp();
    fireEvent.click(screen.getByText('Scorecards'));

    expect(
      await screen.findByRole(
        'heading',
        { level: 1, name: 'Scorecards' },
        { timeout: SCORECARDS_QUERY_TIMEOUT_MS },
      ),
    ).toBeInTheDocument();
    await expectScorecardsEmpty('No scorecards in the last 72 hours');
    expect(window.location.search).toContain('page=scorecards');
  }, SCORECARDS_CASE_TIMEOUT_MS);

  it('restores a scorecard preset from the URL', async () => {
    window.history.replaceState(null, '', '/?page=scorecards&period=7d');
    const fetchMock = installFetch(makeRequest({ id: 'a', title: 'Url card' }));

    await renderApp();

    expect(
      await screen.findByRole(
        'heading',
        { level: 1, name: 'Scorecards' },
        { timeout: SCORECARDS_QUERY_TIMEOUT_MS },
      ),
    ).toBeInTheDocument();
    expect(screen.getByRole('button', { name: '7d' })).toHaveAttribute(
      'aria-pressed',
      'true',
    );
    await expectScorecardsEmpty('No scorecards in the last 7 days');
    await waitFor(() => expect(latestRequests(fetchMock).length).toBeGreaterThan(0), {
      timeout: SCORECARDS_QUERY_TIMEOUT_MS,
    });
    const params = latestRequests(fetchMock)[0]!;
    const since = Number(params.get('since'));
    expect(Math.abs(since - (Date.now() - 7 * 24 * 60 * 60_000))).toBeLessThan(60_000);
    expect(params.has('until')).toBe(false);
  }, SCORECARDS_CASE_TIMEOUT_MS);

  it('restores an applied custom scorecard range from the URL', async () => {
    window.history.replaceState(
      null,
      '',
      '/?page=scorecards&period=custom&startDate=2026-11-01&startTime=08:00&endDate=2026-11-01&endTime=12:00',
    );
    const fetchMock = installFetch(makeRequest({ id: 'a', title: 'Url card' }));

    await renderApp();

    expect(
      await screen.findByLabelText('Start date', undefined, {
        timeout: SCORECARDS_QUERY_TIMEOUT_MS,
      }),
    ).toHaveValue('2026-11-01');
    expect(screen.getByLabelText('Start time')).toHaveValue('08:00');
    expect(screen.getByLabelText('End date')).toHaveValue('2026-11-01');
    expect(screen.getByLabelText('End time')).toHaveValue('12:00');

    const since = new Date(2026, 10, 1, 8, 0, 0, 0).getTime();
    const until = new Date(2026, 10, 1, 12, 0, 59, 999).getTime();
    expect(screen.getByText(appliedRangeLabel(since, until))).toBeInTheDocument();

    await waitFor(() => expect(latestRequests(fetchMock).length).toBeGreaterThan(0), {
      timeout: SCORECARDS_QUERY_TIMEOUT_MS,
    });
    const params = latestRequests(fetchMock)[0]!;
    expect(params.get('since')).toBe(String(since));
    expect(params.get('until')).toBe(String(until));
  }, SCORECARDS_CASE_TIMEOUT_MS);

  it('writes applied scorecard period changes to the URL', async () => {
    const now = new Date(2026, 10, 15, 10, 30, 0, 0).getTime();
    const nowSpy = vi.spyOn(Date, 'now').mockReturnValue(now);
    try {
      window.history.replaceState(null, '', '/?page=scorecards');
      installFetch(makeRequest({ id: 'a', title: 'Url card' }));

      await renderApp();
      expect(
        await screen.findByRole(
          'heading',
          { level: 1, name: 'Scorecards' },
          { timeout: SCORECARDS_QUERY_TIMEOUT_MS },
        ),
      ).toBeInTheDocument();
      await waitFor(
        () => expect(new URLSearchParams(window.location.search).has('period')).toBe(false),
        { timeout: SCORECARDS_QUERY_TIMEOUT_MS },
      );

      fireEvent.click(screen.getByRole('button', { name: '7d' }));
      await waitFor(
        () => expect(new URLSearchParams(window.location.search).get('period')).toBe('7d'),
        { timeout: SCORECARDS_QUERY_TIMEOUT_MS },
      );

      fireEvent.click(screen.getByRole('button', { name: 'Custom' }));
      await waitFor(
        () => expect(new URLSearchParams(window.location.search).get('period')).toBe('custom'),
        { timeout: SCORECARDS_QUERY_TIMEOUT_MS },
      );
      let params = new URLSearchParams(window.location.search);
      expect(params.get('startDate')).toBe('2026-11-08');
      expect(params.get('startTime')).toBe('00:00');
      expect(params.get('endDate')).toBe('2026-11-15');
      expect(params.get('endTime')).toBe('23:59');

      const beforeDraft = window.location.search;
      fireEvent.change(screen.getByLabelText('Start time'), {
        target: { value: '08:00' },
      });
      expect(window.location.search).toBe(beforeDraft);

      fireEvent.click(screen.getByRole('button', { name: 'Apply' }));
      await waitFor(
        () => expect(new URLSearchParams(window.location.search).get('startTime')).toBe('08:00'),
        { timeout: SCORECARDS_QUERY_TIMEOUT_MS },
      );

      fireEvent.click(screen.getByRole('button', { name: 'All' }));
      await waitFor(
        () => expect(new URLSearchParams(window.location.search).get('period')).toBe('all'),
        { timeout: SCORECARDS_QUERY_TIMEOUT_MS },
      );
      params = new URLSearchParams(window.location.search);
      expect(params.has('startDate')).toBe(false);
      expect(params.has('startTime')).toBe(false);
      expect(params.has('endDate')).toBe(false);
      expect(params.has('endTime')).toBe(false);
    } finally {
      nowSpy.mockRestore();
    }
  }, SCORECARDS_CASE_TIMEOUT_MS);

  it.each([
    ['the default', '/?page=scorecards&period=72h'],
    ['an unknown period', '/?page=scorecards&period=bogus'],
    [
      'an incomplete custom range',
      '/?page=scorecards&period=custom&startDate=2026-11-01',
    ],
  ])('normalizes %s to the default 72h load', async (_name, route) => {
    window.history.replaceState(null, '', route);
    const fetchMock = installFetch(makeRequest({ id: 'a', title: 'Url card' }));

    await renderApp();

    await expectScorecardsEmpty('No scorecards in the last 72 hours');
    expect(screen.queryByLabelText('Start date')).not.toBeInTheDocument();
    await waitFor(
      () => {
        const params = new URLSearchParams(window.location.search);
        expect(params.has('period')).toBe(false);
        expect(params.has('startDate')).toBe(false);
      },
      { timeout: SCORECARDS_QUERY_TIMEOUT_MS },
    );
    await waitFor(() => expect(latestRequests(fetchMock).length).toBeGreaterThan(0), {
      timeout: SCORECARDS_QUERY_TIMEOUT_MS,
    });
    const params = latestRequests(fetchMock)[0]!;
    const since = Number(params.get('since'));
    expect(Math.abs(since - (Date.now() - 72 * 60 * 60_000))).toBeLessThan(60_000);
    expect(params.has('until')).toBe(false);
  }, SCORECARDS_CASE_TIMEOUT_MS);

  it('drops the scorecard period on other pages and restores it on return', async () => {
    window.history.replaceState(null, '', '/?page=scorecards&period=7d');
    installFetch(makeRequest({ id: 'a', title: 'Url card' }));

    await renderApp();
    expect(
      await screen.findByRole(
        'heading',
        { level: 1, name: 'Scorecards' },
        { timeout: SCORECARDS_QUERY_TIMEOUT_MS },
      ),
    ).toBeInTheDocument();
    await waitFor(
      () => expect(new URLSearchParams(window.location.search).get('period')).toBe('7d'),
      { timeout: SCORECARDS_QUERY_TIMEOUT_MS },
    );

    fireEvent.click(screen.getByRole('button', { name: 'Skills' }));
    await waitFor(
      () => {
        const params = new URLSearchParams(window.location.search);
        expect(params.get('page')).toBe('skills');
        expect(params.has('period')).toBe(false);
      },
      { timeout: SCORECARDS_QUERY_TIMEOUT_MS },
    );

    fireEvent.click(screen.getByRole('button', { name: 'Scorecards' }));
    await waitFor(
      () => expect(new URLSearchParams(window.location.search).get('period')).toBe('7d'),
      { timeout: SCORECARDS_QUERY_TIMEOUT_MS },
    );
  }, SCORECARDS_CASE_TIMEOUT_MS);

  it('restores the flat layout and period from the URL and keeps unrelated params', async () => {
    window.history.replaceState(
      null,
      '',
      '/?page=scorecards&period=7d&view=flat&utm=keep',
    );
    const fetchMock = installFetch(makeRequest({ id: 'a', title: 'Url card' }));

    const first = await renderApp();
    expect(
      await screen.findByRole(
        'button',
        { name: 'Flat' },
        { timeout: SCORECARDS_QUERY_TIMEOUT_MS },
      ),
    ).toHaveAttribute('aria-pressed', 'true');
    await waitFor(() => expect(feedRequests(fetchMock).length).toBeGreaterThan(0), {
      timeout: SCORECARDS_QUERY_TIMEOUT_MS,
    });
    const expectedSince = feedRequests(fetchMock)[0]!.get('since');
    expect(expectedSince).not.toBeNull();
    let params = new URLSearchParams(window.location.search);
    expect(params.get('period')).toBe('7d');
    expect(params.get('view')).toBe('flat');
    expect(params.get('utm')).toBe('keep');

    first.unmount();
    await renderApp();
    expect(
      await screen.findByRole(
        'button',
        { name: 'Flat' },
        { timeout: SCORECARDS_QUERY_TIMEOUT_MS },
      ),
    ).toHaveAttribute('aria-pressed', 'true');
    await waitFor(() => expect(feedRequests(fetchMock).length).toBeGreaterThanOrEqual(2), {
      timeout: SCORECARDS_QUERY_TIMEOUT_MS,
    });
    expect(
      Math.abs(Number(feedRequests(fetchMock).at(-1)?.get('since')) - Number(expectedSince)),
    ).toBeLessThan(60_000);
    params = new URLSearchParams(window.location.search);
    expect(params.get('view')).toBe('flat');
    expect(params.get('utm')).toBe('keep');
  }, SCORECARDS_CASE_TIMEOUT_MS);

  it('moves between scorecard periods and layouts with browser history', async () => {
    window.history.replaceState(null, '', '/?page=scorecards');
    const fetchMock = installFetch(makeRequest({ id: 'a', title: 'Url card' }));

    await renderApp();
    await expectScorecardsEmpty('No scorecards in the last 72 hours');
    await waitFor(() => expect(latestRequests(fetchMock).length).toBeGreaterThan(0), {
      timeout: SCORECARDS_QUERY_TIMEOUT_MS,
    });

    fireEvent.click(screen.getByRole('button', { name: '7d' }));
    await waitFor(
      () => expect(new URLSearchParams(window.location.search).get('period')).toBe('7d'),
      { timeout: SCORECARDS_QUERY_TIMEOUT_MS },
    );
    await waitFor(() => expect(latestRequests(fetchMock).length).toBeGreaterThanOrEqual(2), {
      timeout: SCORECARDS_QUERY_TIMEOUT_MS,
    });

    fireEvent.click(screen.getByRole('button', { name: 'Flat' }));
    await waitFor(
      () => expect(new URLSearchParams(window.location.search).get('view')).toBe('flat'),
      { timeout: SCORECARDS_QUERY_TIMEOUT_MS },
    );
    await waitFor(() => expect(feedRequests(fetchMock).length).toBeGreaterThan(0), {
      timeout: SCORECARDS_QUERY_TIMEOUT_MS,
    });

    fireEvent.click(screen.getByRole('button', { name: 'Grouped' }));
    await waitFor(
      () => expect(new URLSearchParams(window.location.search).has('view')).toBe(false),
      { timeout: SCORECARDS_QUERY_TIMEOUT_MS },
    );

    window.history.back();
    await waitFor(
      () => expect(new URLSearchParams(window.location.search).get('view')).toBe('flat'),
      { timeout: SCORECARDS_QUERY_TIMEOUT_MS },
    );
    await waitFor(
      () =>
        expect(screen.getByRole('button', { name: 'Flat' })).toHaveAttribute(
          'aria-pressed',
          'true',
        ),
      { timeout: SCORECARDS_QUERY_TIMEOUT_MS },
    );

    window.history.back();
    await waitFor(
      () => {
        const params = new URLSearchParams(window.location.search);
        expect(params.get('period')).toBe('7d');
        expect(params.has('view')).toBe(false);
      },
      { timeout: SCORECARDS_QUERY_TIMEOUT_MS },
    );
    await waitFor(
      () =>
        expect(screen.getByRole('button', { name: '7d' })).toHaveAttribute(
          'aria-pressed',
          'true',
        ),
      { timeout: SCORECARDS_QUERY_TIMEOUT_MS },
    );

    window.history.forward();
    await waitFor(
      () => expect(new URLSearchParams(window.location.search).get('view')).toBe('flat'),
      { timeout: SCORECARDS_QUERY_TIMEOUT_MS },
    );
  }, SCORECARDS_CASE_TIMEOUT_MS);

  it('preserves unrelated query parameters when the scorecard period changes', async () => {
    window.history.replaceState(null, '', '/?page=scorecards&utm=keep');
    installFetch(makeRequest({ id: 'a', title: 'Url card' }));

    await renderApp();
    await expectScorecardsEmpty('No scorecards in the last 72 hours');

    fireEvent.click(screen.getByRole('button', { name: '7d' }));
    await waitFor(
      () => expect(new URLSearchParams(window.location.search).get('period')).toBe('7d'),
      { timeout: SCORECARDS_QUERY_TIMEOUT_MS },
    );
    expect(new URLSearchParams(window.location.search).get('utm')).toBe('keep');

    fireEvent.click(screen.getByRole('button', { name: 'Flat' }));
    await waitFor(
      () => expect(new URLSearchParams(window.location.search).get('view')).toBe('flat'),
      { timeout: SCORECARDS_QUERY_TIMEOUT_MS },
    );
    expect(new URLSearchParams(window.location.search).get('utm')).toBe('keep');
  }, SCORECARDS_CASE_TIMEOUT_MS);

  it('focuses a cell from the flat feed and records it like the sidebar', async () => {
    window.history.replaceState(null, '', '/?page=scorecards');
    const report = {
      id: 's1',
      cellId: 'c1',
      windowStart: 1_000,
      windowEnd: 2_000,
      windowMinutes: 360,
      content: 'Alpha flat report',
      stats: {},
      createdAt: 2_000,
    };
    const fetchMock = installFetch(
      makeRequest({ id: 'a', title: 'Url card' }),
      [],
      [makeCell('c1', 'Alpha')],
      [],
      [report],
    );

    await renderApp();

    expect(
      await screen.findByRole(
        'heading',
        { level: 1, name: 'Scorecards' },
        { timeout: SCORECARDS_QUERY_TIMEOUT_MS },
      ),
    ).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Flat' }));
    fireEvent.click(
      await screen.findByRole(
        'button',
        { name: 'Focus Alpha' },
        { timeout: SCORECARDS_QUERY_TIMEOUT_MS },
      ),
    );

    await waitFor(
      () => {
        expect(window.location.search).toContain('page=scorecards');
        expect(window.location.search).toContain('cell=c1');
      },
      { timeout: SCORECARDS_QUERY_TIMEOUT_MS },
    );
    expect(window.location.search).not.toContain('master=1');
    await waitFor(
      () => expect(screen.queryByRole('button', { name: 'Flat' })).not.toBeInTheDocument(),
      { timeout: SCORECARDS_QUERY_TIMEOUT_MS },
    );
    await waitFor(
      () =>
        expect(
          fetchMock.mock.calls.some(([url]) => {
            const parsed = new URL(String(url), 'http://localhost');
            return (
              parsed.pathname === '/api/summaries' &&
              parsed.searchParams.get('cellId') === 'c1'
            );
          }),
        ).toBe(true),
      { timeout: SCORECARDS_QUERY_TIMEOUT_MS },
    );
  }, SCORECARDS_CASE_TIMEOUT_MS);

  it('shares budget alert acknowledgement between the banner and the usage page', async () => {
    installFetch(makeRequest({ id: 'a', title: 'Url card' }), [], [], [makeBudgetAlert()]);

    await renderApp();
    expect(
      await screen.findByRole('button', {
        name: 'Dismiss budget alert for overall spend',
      }, { timeout: ASYNC_TIMEOUT_MS }),
    ).toBeInTheDocument();

    fireEvent.click(screen.getByText('Usage'));
    expect(await screen.findByText('Monthly budgets', undefined, { timeout: ASYNC_TIMEOUT_MS })).toBeInTheDocument();
    await waitFor(() =>
      expect(
        screen.getAllByRole('button', {
          name: 'Dismiss budget alert for overall spend',
        }),
      ).toHaveLength(2), { timeout: ASYNC_TIMEOUT_MS },
    );

    fireEvent.click(
      within(screen.getByLabelText('Budget alerts')).getByRole('button', {
        name: 'Dismiss budget alert for overall spend',
      }),
    );

    await waitFor(() =>
      expect(
        screen.queryByRole('button', {
          name: 'Dismiss budget alert for overall spend',
        }),
      ).not.toBeInTheDocument(), { timeout: ASYNC_TIMEOUT_MS },
    );
    expect(screen.queryByText(/Overall spend reached 80%/)).not.toBeInTheDocument();
  }, APP_TEST_TIMEOUT_MS);

  it('refreshes the banner after snoozing a pause from Config', async () => {
    installFetch(makeRequest({ id: 'a', title: 'Url card' }));
    const baseFetch = globalThis.fetch;
    let overridden = false;
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        if (url === '/api/budgets/overrides' && init?.method === 'POST') {
          overridden = true;
          return jsonResponse({ override: { id: 'o1' }, created: true }, 201);
        }
        if (url === '/api/budgets') return jsonResponse(makePausedBudgetView(overridden));
        return baseFetch(input, init);
      }),
    );

    await renderApp();
    expect(await screen.findByText(/Overall spend hard cap reached/, undefined, { timeout: ASYNC_TIMEOUT_MS })).toBeInTheDocument();

    fireEvent.click(screen.getByText('Config'));
    await waitFor(() =>
      expect(
        screen.getAllByRole('button', { name: 'Snooze overall spend' }),
      ).toHaveLength(2), { timeout: ASYNC_TIMEOUT_MS },
    );

    fireEvent.click(
      within(screen.getByTestId('spend-budgets-card')).getByRole('button', {
        name: 'Snooze overall spend',
      }),
    );

    await waitFor(() =>
      expect(screen.getAllByText(/New work is allowed/).length).toBeGreaterThan(0), { timeout: ASYNC_TIMEOUT_MS },
    );
  }, APP_TEST_TIMEOUT_MS);

  it('refreshes the banner after saving a cell pause off', async () => {
    const cell: CellDetail = {
      ...makeCell(),
      monthlyBudgetUsd: 100,
      pauseOnExceeded: true,
    };
    installFetch(makeRequest({ id: 'a', title: 'Url card' }), [], [cell]);
    const baseFetch = globalThis.fetch;
    let paused = true;
    const calls: string[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        const method = init?.method ?? 'GET';
        calls.push(`${method} ${url}`);
        if (url === '/api/cells/c1' && method === 'PATCH') {
          paused = false;
          return jsonResponse({ ...cell, pauseOnExceeded: false });
        }
        if (url === '/api/budgets') return jsonResponse(makeCellPausedBudgetView(cell, paused));
        return baseFetch(input, init);
      }),
    );

    await renderApp();
    expect(await screen.findByText(/Alpha hard cap reached/, undefined, { timeout: ASYNC_TIMEOUT_MS })).toBeInTheDocument();

    fireEvent.click(await screen.findByRole('button', { name: 'Edit Alpha' }, { timeout: ASYNC_TIMEOUT_MS }));
    const pauseToggle = await screen.findByRole('checkbox', {
      name: /pause this cell's new work when its budget is exceeded/i,
    }, { timeout: ASYNC_TIMEOUT_MS });
    await waitFor(() => expect(pauseToggle).toBeEnabled(), { timeout: ASYNC_TIMEOUT_MS });
    fireEvent.click(pauseToggle);
    const saveButton = screen.getByRole('button', { name: 'Save cell' });
    await waitFor(() => expect(saveButton).toBeEnabled(), { timeout: ASYNC_TIMEOUT_MS });
    fireEvent.click(saveButton);

    await waitFor(() =>
      expect(screen.queryByText(/Alpha hard cap reached/)).not.toBeInTheDocument(), { timeout: ASYNC_TIMEOUT_MS },
    );
    const patchAt = calls.indexOf('PATCH /api/cells/c1');
    expect(patchAt).toBeGreaterThan(-1);
    expect(calls.lastIndexOf('GET /api/budgets')).toBeGreaterThan(patchAt);
  }, APP_TEST_TIMEOUT_MS);

  it('refreshes the banner after saving a cell pause on', async () => {
    const cell: CellDetail = {
      ...makeCell(),
      monthlyBudgetUsd: 100,
      pauseOnExceeded: false,
    };
    installFetch(makeRequest({ id: 'a', title: 'Url card' }), [], [cell]);
    const baseFetch = globalThis.fetch;
    let paused = false;
    const calls: string[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        const method = init?.method ?? 'GET';
        calls.push(`${method} ${url}`);
        if (url === '/api/cells/c1' && method === 'PATCH') {
          paused = true;
          return jsonResponse({ ...cell, pauseOnExceeded: true });
        }
        if (url === '/api/budgets') return jsonResponse(makeCellPausedBudgetView(cell, paused));
        return baseFetch(input, init);
      }),
    );

    await renderApp();
    await waitFor(() =>
      expect(screen.queryByText(/Alpha hard cap reached/)).not.toBeInTheDocument(), { timeout: ASYNC_TIMEOUT_MS },
    );

    fireEvent.click(await screen.findByRole('button', { name: 'Edit Alpha' }, { timeout: ASYNC_TIMEOUT_MS }));
    const pauseToggle = await screen.findByRole('checkbox', {
      name: /pause this cell's new work when its budget is exceeded/i,
    }, { timeout: ASYNC_TIMEOUT_MS });
    await waitFor(() => expect(pauseToggle).toBeEnabled(), { timeout: ASYNC_TIMEOUT_MS });
    fireEvent.click(pauseToggle);
    const saveButton = screen.getByRole('button', { name: 'Save cell' });
    await waitFor(() => expect(saveButton).toBeEnabled(), { timeout: ASYNC_TIMEOUT_MS });
    fireEvent.click(saveButton);

    expect(await screen.findByText(/Alpha hard cap reached/, undefined, { timeout: ASYNC_TIMEOUT_MS })).toBeInTheDocument();
    const patchAt = calls.indexOf('PATCH /api/cells/c1');
    expect(patchAt).toBeGreaterThan(-1);
    expect(calls.lastIndexOf('GET /api/budgets')).toBeGreaterThan(patchAt);
  }, APP_TEST_TIMEOUT_MS);

  it('refreshes the banner after deleting a cell', async () => {
    const cell: CellDetail = {
      ...makeCell(),
      monthlyBudgetUsd: 100,
      pauseOnExceeded: true,
    };
    const cells = [cell];
    installFetch(makeRequest({ id: 'a', title: 'Url card' }), [], cells);
    const baseFetch = globalThis.fetch;
    let deleted = false;
    const calls: string[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        const method = init?.method ?? 'GET';
        calls.push(`${method} ${url}`);
        if (url === '/api/cells/c1' && method === 'DELETE') {
          deleted = true;
          cells.splice(0, cells.length);
          return new Response(null, { status: 204 });
        }
        if (url === '/api/budgets') {
          if (deleted) return jsonResponse(makeCellPausedBudgetView(cell, false));
          return jsonResponse({
            ...makeCellPausedBudgetView(cell, true),
            alerts: [makeBudgetAlert({ scope: 'cell', cellId: 'c1', cellName: 'Alpha' })],
          });
        }
        return baseFetch(input, init);
      }),
    );

    await renderApp();
    expect(
      await screen.findByText(/Alpha hard cap reached/, undefined, { timeout: ASYNC_TIMEOUT_MS }),
    ).toBeInTheDocument();
    expect(
      await screen.findByText(/Alpha reached 80%/, undefined, { timeout: ASYNC_TIMEOUT_MS }),
    ).toBeInTheDocument();

    fireEvent.click(
      await screen.findByRole('button', { name: 'Delete Alpha' }, { timeout: ASYNC_TIMEOUT_MS }),
    );

    await waitFor(
      () => {
        expect(screen.queryByText(/Alpha hard cap reached/)).not.toBeInTheDocument();
        expect(screen.queryByText(/Alpha reached 80%/)).not.toBeInTheDocument();
      },
      { timeout: ASYNC_TIMEOUT_MS },
    );
    await waitFor(
      () =>
        expect(
          screen.queryByRole('button', { name: 'Delete Alpha' }),
        ).not.toBeInTheDocument(),
      { timeout: ASYNC_TIMEOUT_MS },
    );

    const deleteAt = calls.indexOf('DELETE /api/cells/c1');
    expect(deleteAt).toBeGreaterThan(-1);
    expect(calls.lastIndexOf('GET /api/budgets')).toBeGreaterThan(deleteAt);
  }, APP_TEST_TIMEOUT_MS);

  it('removes a sidebar-deleted cell from the open Config page', async () => {
    const cell = makeCell();
    const cells = [cell];
    installFetch(makeRequest({ id: 'a', title: 'Url card' }), [], cells);
    const baseFetch = globalThis.fetch;
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        const method = init?.method ?? 'GET';
        if (url === '/api/cells/c1' && method === 'DELETE') {
          cells.splice(0, cells.length);
          return new Response(null, { status: 204 });
        }
        return baseFetch(input, init);
      }),
    );

    await renderApp();
    fireEvent.click(screen.getByText('Config'));

    expect(
      await screen.findByRole(
        'checkbox',
        { name: 'Alpha master' },
        { timeout: ASYNC_TIMEOUT_MS },
      ),
    ).toBeInTheDocument();

    fireEvent.click(
      await screen.findByRole(
        'button',
        { name: 'Delete Alpha' },
        { timeout: ASYNC_TIMEOUT_MS },
      ),
    );

    await waitFor(
      () =>
        expect(
          screen.queryByRole('checkbox', { name: 'Alpha master' }),
        ).not.toBeInTheDocument(),
      { timeout: ASYNC_TIMEOUT_MS },
    );
    expect(
      screen.getByText('No cells yet. Create one in the left menu.'),
    ).toBeInTheDocument();
  }, APP_TEST_TIMEOUT_MS);

  it('updates the shared cell list after a Config master toggle', async () => {
    const cell = makeCell();
    const cells = [cell];
    installFetch(makeRequest({ id: 'a', title: 'Url card' }), [], cells);
    const baseFetch = globalThis.fetch;
    let cellGets = 0;
    let patchBody: unknown;
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        const method = init?.method ?? 'GET';
        if (url === '/api/cells' && method === 'GET') {
          cellGets += 1;
        }
        if (url === '/api/cells/c1' && method === 'PATCH') {
          patchBody = JSON.parse(String(init?.body));
          cells[0] = { ...cells[0], ...(patchBody as Partial<CellDetail>) };
          return jsonResponse(cells[0]);
        }
        return baseFetch(input, init);
      }),
    );

    await renderApp();
    fireEvent.click(screen.getByText('Config'));

    const toggle = await screen.findByRole(
      'checkbox',
      { name: 'Alpha master' },
      { timeout: ASYNC_TIMEOUT_MS },
    );
    expect(toggle).toBeChecked();
    await waitFor(() => expect(cellGets).toBe(1), { timeout: ASYNC_TIMEOUT_MS });

    fireEvent.click(toggle);

    await waitFor(
      () =>
        expect(
          screen.getByRole('checkbox', { name: 'Alpha master' }),
        ).not.toBeChecked(),
      { timeout: ASYNC_TIMEOUT_MS },
    );
    expect(patchBody).toEqual({ masterEnabled: false });
    expect(cellGets).toBe(1);
  }, APP_TEST_TIMEOUT_MS);

  it('shows a sidebar cell edit in the open Config page', async () => {
    const cell = makeCell();
    const cells = [cell];
    installFetch(makeRequest({ id: 'a', title: 'Url card' }), [], cells);
    const baseFetch = globalThis.fetch;
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        if (url === '/api/cells/c1' && init?.method === 'PATCH') {
          const patch = JSON.parse(String(init.body)) as Partial<CellDetail>;
          cells[0] = { ...cells[0], ...patch };
          return jsonResponse(cells[0]);
        }
        return baseFetch(input, init);
      }),
    );

    await renderApp();
    fireEvent.click(screen.getByText('Config'));
    expect(
      await screen.findByRole(
        'checkbox',
        { name: 'Alpha master' },
        { timeout: ASYNC_TIMEOUT_MS },
      ),
    ).toBeInTheDocument();

    fireEvent.click(
      await screen.findByRole(
        'button',
        { name: 'Edit Alpha' },
        { timeout: ASYNC_TIMEOUT_MS },
      ),
    );
    fireEvent.change(await screen.findByLabelText('Cell name'), {
      target: { value: 'Beta' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Save cell' }));

    expect(
      await screen.findByRole(
        'checkbox',
        { name: 'Beta master' },
        { timeout: ASYNC_TIMEOUT_MS },
      ),
    ).toBeInTheDocument();
    expect(screen.queryByRole('checkbox', { name: 'Alpha master' })).not.toBeInTheDocument();
  }, APP_TEST_TIMEOUT_MS);

  it('refreshes Config budget rows after snoozing a pause from the banner', async () => {
    installFetch(makeRequest({ id: 'a', title: 'Url card' }));
    const baseFetch = globalThis.fetch;
    let overridden = false;
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url === '/api/budgets/overrides' && init?.method === 'POST') {
        overridden = true;
        return jsonResponse({ override: { id: 'o1' }, created: true }, 201);
      }
      if (url === '/api/budgets') return jsonResponse(makePausedBudgetView(overridden));
      return baseFetch(input, init);
    });
    vi.stubGlobal('fetch', fetchMock);

    await renderApp();
    expect(await screen.findByText(/Overall spend hard cap reached/, undefined, { timeout: ASYNC_TIMEOUT_MS })).toBeInTheDocument();

    const budgetGets = fetchMock.mock.calls.filter(
      ([input]) => String(input) === '/api/budgets',
    ).length;
    fireEvent.click(screen.getByText('Config'));
    const banner = screen.getByLabelText('Budget alerts');
    const bannerSnooze = await within(banner).findByRole('button', {
      name: 'Snooze overall spend',
    }, { timeout: ASYNC_TIMEOUT_MS });
    await waitFor(() =>
      expect(
        screen.getAllByRole('button', { name: 'Snooze overall spend' }),
      ).toHaveLength(2), { timeout: ASYNC_TIMEOUT_MS },
    );
    expect(
      fetchMock.mock.calls.filter(([input]) => String(input) === '/api/budgets'),
    ).toHaveLength(budgetGets);

    fireEvent.click(bannerSnooze);

    await waitFor(() =>
      expect(screen.getByText('snoozed')).toBeInTheDocument(), { timeout: ASYNC_TIMEOUT_MS },
    );
    expect(
      screen.getByText(/an override is admitting new work until/),
    ).toBeInTheDocument();
    expect(screen.getAllByText(/New work is allowed/).length).toBeGreaterThan(0);
  }, APP_TEST_TIMEOUT_MS);

  it('opens the config page and records it in the URL', async () => {
    installFetch(makeRequest({ id: 'a', title: 'Url card' }));

    await renderApp();
    fireEvent.click(screen.getByText('Config'));

    expect(await screen.findByText('Cell master', undefined, { timeout: ASYNC_TIMEOUT_MS })).toBeInTheDocument();
    expect(window.location.search).toContain('page=config');
  }, APP_TEST_TIMEOUT_MS);

  it('opens and closes the mobile menu', async () => {
    installFetch(makeRequest({ id: 'a', title: 'Nav card' }));
    await renderApp();

    const toggle = screen.getByRole('button', { name: 'Open menu' });
    expect(toggle).toHaveAttribute('aria-expanded', 'false');
    expect(screen.getByTestId('sidebar')).toHaveAttribute('data-open', 'false');

    fireEvent.click(toggle);
    expect(toggle).toHaveAttribute('aria-expanded', 'true');
    expect(screen.getByTestId('sidebar')).toHaveAttribute('data-open', 'true');

    fireEvent.click(screen.getByText('Knowledge base'));
    expect(toggle).toHaveAttribute('aria-expanded', 'false');
    expect(screen.getByTestId('sidebar')).toHaveAttribute('data-open', 'false');
  });

  it('mounts the shell, nav, cells, and board', async () => {
    installFetch(makeRequest({ id: 'a', title: 'Mounted card' }));

    await renderApp();

    expect(screen.getAllByText('Agent Process Segments').length).toBeGreaterThan(0);
    expect(screen.getByText('headless agent orchestration')).toBeInTheDocument();
    expect(screen.getByText('Knowledge base')).toBeInTheDocument();
    expect(screen.getByText('Skills')).toBeInTheDocument();
    expect(screen.getByText('All cells')).toBeInTheDocument();
    expect(await screen.findByText('Mounted card')).toBeInTheDocument();
    expect(screen.getByTestId('column-intake')).toHaveTextContent('Mounted card');
  });

  it('links to the GitHub repository beside Help', async () => {
    installFetch(makeRequest({ id: 'a', title: 'Repo card' }));

    await renderApp();

    const link = screen.getByRole('link', { name: 'GitHub repository' });
    expect(link).toHaveAttribute('href', 'https://github.com/jlucero805/AgentProcessSegments');
    expect(link).toHaveAttribute('target', '_blank');
    expect(link).toHaveAttribute('rel', 'noopener noreferrer');
    expect(screen.getByRole('button', { name: 'Help' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'GitHub repository' })).not.toBeInTheDocument();
  });

  it('opens the repo link without opening Help', async () => {
    installFetch(makeRequest({ id: 'a', title: 'Repo card' }));

    await renderApp();

    const link = screen.getByRole('link', { name: 'GitHub repository' });
    // jsdom cannot open a new tab; block the default navigation we are not testing.
    link.addEventListener('click', (event) => event.preventDefault());
    fireEvent.click(link);

    expect(screen.queryByRole('dialog', { name: 'Documentation' })).not.toBeInTheDocument();
    expect(window.location.search).not.toContain('help=');
  });

  it('closes the mobile menu from the repo link', async () => {
    installFetch(makeRequest({ id: 'a', title: 'Nav card' }));
    await renderApp();

    fireEvent.click(screen.getByRole('button', { name: 'Open menu' }));
    expect(screen.getByTestId('sidebar')).toHaveAttribute('data-open', 'true');

    const link = screen.getByRole('link', { name: 'GitHub repository' });
    link.addEventListener('click', (event) => event.preventDefault());
    fireEvent.click(link);

    expect(screen.getByTestId('sidebar')).toHaveAttribute('data-open', 'false');
  });

  it('opens the docs from the sidebar and restores focus on close', async () => {
    installFetch(makeRequest({ id: 'a', title: 'Docs card' }));

    await renderApp();
    const help = await screen.findByRole('button', { name: 'Help' });
    fireEvent.click(help);

    expect(await screen.findByRole('dialog', { name: 'Documentation' })).toBeInTheDocument();
    expect(await screen.findByText('Help article body.')).toBeInTheDocument();
    expect(window.location.search).toContain('help=getting-started');

    fireEvent.click(screen.getByRole('button', { name: 'Close help' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
    await waitFor(() => expect(help).toHaveFocus());
    expect(window.location.search).not.toContain('help=');
  });

  it('opens a docs deep link and follows popstate', async () => {
    window.history.replaceState(null, '', '/?help=07-process-segments');
    installFetch(makeRequest({ id: 'a', title: 'Docs card' }));

    await renderApp();
    expect(await screen.findByRole('dialog', { name: 'Documentation' })).toBeInTheDocument();
    expect(await screen.findByText('Process segments article.')).toBeInTheDocument();
    expect(window.location.search).toContain('help=07-process-segments');

    window.history.replaceState(null, '', '/?help=getting-started');
    window.dispatchEvent(new PopStateEvent('popstate'));

    expect(await screen.findByText('Help article body.')).toBeInTheDocument();
    expect(window.location.search).toContain('help=getting-started');
  });

  it('deep-links from Alert delivery to the webhook signature section', async () => {
    installFetch(makeRequest({ id: 'a', title: 'Docs card' }));

    await renderApp();
    fireEvent.click(screen.getByText('Config'));

    const link = await screen.findByRole('link', { name: 'Verify webhook signatures' }, { timeout: ASYNC_TIMEOUT_MS });
    expect(link).toHaveAttribute('href', '?help=08-user-workflows#verify-webhook-signatures');
    fireEvent.click(link);

    expect(await screen.findByRole('dialog', { name: 'Documentation' }, { timeout: ASYNC_TIMEOUT_MS })).toBeInTheDocument();
    expect(
      await screen.findByRole('heading', { name: 'Verify webhook signatures' }, { timeout: ASYNC_TIMEOUT_MS }),
    ).toBeInTheDocument();
    expect(window.location.search).toContain('page=config');
    expect(window.location.search).toContain('help=08-user-workflows');
    expect(window.location.hash).toBe('#verify-webhook-signatures');

    window.history.replaceState(null, '', '/?page=config');
    window.dispatchEvent(new PopStateEvent('popstate'));
    await waitFor(() =>
      expect(screen.queryByRole('dialog', { name: 'Documentation' })).not.toBeInTheDocument(), { timeout: ASYNC_TIMEOUT_MS },
    );
    expect(await screen.findByText('Cell master', undefined, { timeout: ASYNC_TIMEOUT_MS })).toBeInTheDocument();
  }, APP_TEST_TIMEOUT_MS);

  it('opens a Help section from the URL hash', async () => {
    window.history.replaceState(null, '', '/?help=08-user-workflows#verify-webhook-signatures');
    installFetch(makeRequest({ id: 'a', title: 'Docs card' }));

    await renderApp();

    expect(await screen.findByRole('dialog', { name: 'Documentation' })).toBeInTheDocument();
    expect(
      await screen.findByRole('heading', { name: 'Verify webhook signatures' }),
    ).toBeInTheDocument();
    expect(window.location.search).toContain('help=08-user-workflows');
    expect(window.location.hash).toBe('#verify-webhook-signatures');
  });

  it('moves between docs pages with browser back and forward', async () => {
    window.history.replaceState(null, '', '/?help=getting-started');
    installFetch(makeRequest({ id: 'a', title: 'Docs card' }));

    await renderApp();
    expect(await screen.findByRole('dialog', { name: 'Documentation' }, { timeout: ASYNC_TIMEOUT_MS })).toBeInTheDocument();
    expect(await screen.findByText('Help article body.', undefined, { timeout: ASYNC_TIMEOUT_MS })).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Process segments' }));
    expect(await screen.findByText('Process segments article.', undefined, { timeout: ASYNC_TIMEOUT_MS })).toBeInTheDocument();
    expect(window.location.search).toContain('help=07-process-segments');

    window.history.back();
    await waitFor(() => expect(window.location.search).toContain('help=getting-started'), { timeout: ASYNC_TIMEOUT_MS });
    expect(await screen.findByText('Help article body.', undefined, { timeout: ASYNC_TIMEOUT_MS })).toBeInTheDocument();

    window.history.forward();
    await waitFor(() => expect(window.location.search).toContain('help=07-process-segments'), { timeout: ASYNC_TIMEOUT_MS });
    expect(await screen.findByText('Process segments article.', undefined, { timeout: ASYNC_TIMEOUT_MS })).toBeInTheDocument();
  }, APP_TEST_TIMEOUT_MS);
  it('removes a sidebar-deleted cell from the open Usage filter', async () => {
    const cell = makeCell();
    const cells = [cell];
    const baseFetch = installFetch(makeRequest({ id: 'a', title: 'Usage card' }), [], cells);
    let cellGets = 0;
    const usageUrls: string[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        const method = init?.method ?? 'GET';
        if (url === '/api/cells' && method === 'GET') cellGets += 1;
        if (url.startsWith('/api/usage')) usageUrls.push(url);
        if (url === '/api/cells/c1' && method === 'DELETE') {
          cells.splice(0, cells.length);
          return new Response(null, { status: 204 });
        }
        return baseFetch(input, init);
      }),
    );

    await renderApp();
    fireEvent.click(screen.getByText('Usage'));

    const filter = await screen.findByLabelText(
      'Filter usage by cell',
      undefined,
      { timeout: ASYNC_TIMEOUT_MS },
    );
    await waitFor(() => expect(cellGets).toBe(1), { timeout: ASYNC_TIMEOUT_MS });
    fireEvent.change(filter, { target: { value: 'c1' } });
    await waitFor(
      () => expect(usageUrls.some((url) => url.includes('cellId=c1'))).toBe(true),
      { timeout: ASYNC_TIMEOUT_MS },
    );

    fireEvent.click(
      await screen.findByRole('button', { name: 'Delete Alpha' }, { timeout: ASYNC_TIMEOUT_MS }),
    );

    await waitFor(
      () => expect(screen.queryByRole('option', { name: 'Alpha' })).not.toBeInTheDocument(),
      { timeout: ASYNC_TIMEOUT_MS },
    );
    expect(screen.getByLabelText('Filter usage by cell')).toHaveValue('');
    await waitFor(
      () => expect(usageUrls.at(-1)).not.toContain('cellId='),
      { timeout: ASYNC_TIMEOUT_MS },
    );
    expect(cellGets).toBe(2);
  }, APP_TEST_TIMEOUT_MS);

  it('adds a created cell to the open Usage filter without a remount', async () => {
    const cells = [makeCell()];
    const baseFetch = installFetch(makeRequest({ id: 'a', title: 'Create card' }), [], cells);
    let cellGets = 0;
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        const method = init?.method ?? 'GET';
        if (url === '/api/cells' && method === 'GET') cellGets += 1;
        if (url === '/api/cells' && method === 'POST') {
          const created = makeCell('c2', 'Beta');
          cells.push(created);
          return jsonResponse(created, 201);
        }
        if (url.startsWith('/api/cell-drafts/')) {
          if (method === 'DELETE') return new Response(null, { status: 204 });
          return jsonResponse({ id: 'draft', name: 'Beta', updatedAt: 1 });
        }
        if (url.includes('__setup__') && url.endsWith('/clarify')) {
          return jsonResponse({ started: false, transcript: [] });
        }
        return baseFetch(input, init);
      }),
    );

    await renderApp();
    fireEvent.click(screen.getByText('Usage'));
    await screen.findByLabelText('Filter usage by cell', undefined, {
      timeout: ASYNC_TIMEOUT_MS,
    });
    expect(screen.queryByRole('option', { name: 'Beta' })).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'New cell' }));
    fireEvent.change(await screen.findByLabelText('Cell name'), {
      target: { value: 'Beta' },
    });
    const submit = screen.getByTestId('cell-submit');
    await waitFor(() => expect(submit).toBeEnabled(), { timeout: ASYNC_TIMEOUT_MS });
    fireEvent.click(submit);

    expect(
      await screen.findByRole('option', { name: 'Beta' }, { timeout: ASYNC_TIMEOUT_MS }),
    ).toBeInTheDocument();
    await waitFor(() => expect(cellGets).toBe(2), { timeout: ASYNC_TIMEOUT_MS });
  }, APP_TEST_TIMEOUT_MS);

  it('does not fetch cells from page mounts or the master poll, and closes a deleted master', async () => {
    const cell = makeCell();
    const cells = [cell];
    const baseFetch = installFetch(makeRequest({ id: 'a', title: 'Master card' }), [], cells);
    let cellGets = 0;
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        const method = init?.method ?? 'GET';
        if (url === '/api/cells' && method === 'GET') cellGets += 1;
        if (url === '/api/cells/c1' && method === 'DELETE') {
          cells.splice(0, cells.length);
          return new Response(null, { status: 204 });
        }
        return baseFetch(input, init);
      }),
    );

    await renderApp();
    await waitFor(() => expect(cellGets).toBe(1), { timeout: ASYNC_TIMEOUT_MS });

    fireEvent.click(screen.getByText('Usage'));
    expect(await screen.findByText('Cost over time', undefined, { timeout: ASYNC_TIMEOUT_MS })).toBeInTheDocument();
    fireEvent.click(screen.getByText('Scorecards'));
    expect(await screen.findByText('Scorecards', { selector: 'h1' }, { timeout: ASYNC_TIMEOUT_MS })).toBeInTheDocument();

    fireEvent.click(await screen.findByRole('button', { name: 'Alpha' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Cell master' }));
    expect(
      await screen.findByText('Alpha · process automation', undefined, {
        timeout: ASYNC_TIMEOUT_MS,
      }),
    ).toBeInTheDocument();
    expect(cellGets).toBe(1);

    fireEvent.click(screen.getByRole('button', { name: 'Delete Alpha' }));
    await waitFor(() => expect(screen.queryByTestId('master-detail')).not.toBeInTheDocument(), {
      timeout: ASYNC_TIMEOUT_MS,
    });
    await waitFor(() => expect(cellGets).toBe(2), { timeout: ASYNC_TIMEOUT_MS });
    expect(window.location.search).not.toContain('cell=c1');
  }, APP_TEST_TIMEOUT_MS);

  it('falls back to all cells when a Scorecards deep link loses its cell', async () => {
    const cells = [makeCell('c1', 'Alpha')];
    window.history.replaceState(null, '', '/?page=scorecards&cell=c1');
    installFetch(makeRequest({ id: 'a', title: 'Url card' }), [], cells);
    const baseFetch = globalThis.fetch;
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        if (url === '/api/cells/c1' && init?.method === 'DELETE') {
          cells.splice(0, cells.length);
          return new Response(null, { status: 204 });
        }
        return baseFetch(input, init);
      }),
    );

    await renderApp();
    expect(
      await screen.findByRole('heading', { name: 'Scorecards' }, { timeout: ASYNC_TIMEOUT_MS }),
    ).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Grouped' })).not.toBeInTheDocument();

    fireEvent.click(
      await screen.findByRole('button', { name: 'Delete Alpha' }, { timeout: ASYNC_TIMEOUT_MS }),
    );

    expect(
      await screen.findByRole('button', { name: 'Grouped' }, { timeout: ASYNC_TIMEOUT_MS }),
    ).toBeInTheDocument();
    await waitFor(() => expect(window.location.search).not.toContain('cell='), {
      timeout: ASYNC_TIMEOUT_MS,
    });
  }, APP_TEST_TIMEOUT_MS);

});
