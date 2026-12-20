import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { UsagePage } from './UsagePage';
import {
  jsonResponse,
  makeCellsFeed,
  makeProcessResponse,
  makeUsageResponse,
} from './test/fixtures';
import type {
  BudgetAlert,
  BudgetsResponse,
  CellDetail,
  ProcessResponse,
  UsageResponse,
  UsageSegment,
} from './types';
import type { BudgetFeed } from './useBudgets';

// The page loads usage and budgets before rendering. Give its slow async cases room
// under full-suite load while keeping them bounded.
const ASYNC_TIMEOUT_MS = 10_000;
const USAGE_TEST_TIMEOUT_MS = 30_000;

const CELLS: CellDetail[] = [
  {
    id: 'cell-1',
    name: 'Alpha',
    masterEnabled: true,
    masterIntervalMinutes: null,
    maxConcurrent: 3,
    harness: null,
    model: null,
    effort: null,
    monthlyBudgetUsd: null,
    pauseOnExceeded: false,
    pauseOnUnknownCost: false,
    autocompactPercent: 80,
    turnTimeoutMs: null,
    process: null,
    createdAt: 1,
  },
];

const CELL_B: CellDetail = {
  ...CELLS[0]!,
  id: 'cell-2',
  name: 'Beta',
  createdAt: 2,
};

const BUDGETS: BudgetsResponse = {
  periodStart: Date.UTC(2026, 10, 1),
  periodEnd: Date.UTC(2026, 11, 1),
  alertAtPercent: 80,
  statuses: [
    {
      scope: 'overall',
      cellId: null,
      cellName: null,
      label: 'Overall',
      periodStart: Date.UTC(2026, 10, 1),
      periodEnd: Date.UTC(2026, 11, 1),
      budgetUsd: 100,
      spendUsd: 85,
      remainingUsd: 15,
      percentUsed: 85,
      pricedTurns: 3,
      unknownCostTurns: 1,
      spendIsLowerBound: true,
      state: 'warning',
      pauseOnExceeded: true,
      pauseOnUnknownCost: false,
      capSpendUsd: 85,
      capSpendIsLowerBound: true,
      unpricedTurns: 0,
      paused: false,
      pauseReason: null,
      overrideId: null,
      overrideExpiresAt: null,
    },
  ],
  alerts: [],
  pauses: [],
  overrides: [],
};

const ALERT: BudgetAlert = {
  id: 'a1',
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
};

function makeFeed(overrides: Partial<BudgetFeed> = {}): BudgetFeed {
  return {
    budgets: BUDGETS,
    error: null,
    loading: false,
    refresh: vi.fn(async () => {}),
    reload: vi.fn(async () => null),
    acknowledge: vi.fn(async () => {}),
    snooze: vi.fn(async () => {}),
    revokeOverride: vi.fn(async () => {}),
    ...overrides,
  };
}

function renderUsage(
  overrides: Partial<BudgetFeed> = {},
  onError = vi.fn(),
  cellsFeed = makeCellsFeed({ cells: CELLS }),
  scope: {
    cellId?: string | null;
    segment?: UsageSegment | null;
    model?: string | null;
    onSelectCell?: (cellId: string | null) => void;
    onSelectSegment?: (segment: UsageSegment | null) => void;
    onSelectModel?: (model: string | null) => void;
    onSelectRequest?: (requestId: string) => void;
    refreshToken?: number;
  } = {},
) {
  const budgetFeed = makeFeed(overrides);
  const onSelectCell = scope.onSelectCell ?? vi.fn();
  const onSelectSegment = scope.onSelectSegment ?? vi.fn();
  const onSelectModel = scope.onSelectModel ?? vi.fn();
  const onSelectRequest = scope.onSelectRequest ?? vi.fn();
  const refreshToken = scope.refreshToken ?? 0;
  const activeScope = { ...scope };
  let activeCellsFeed = cellsFeed;
  const element = (token: number) => (
    <UsagePage
      onError={onError}
      budgetFeed={budgetFeed}
      cellsFeed={activeCellsFeed}
      cellId={activeScope.cellId ?? null}
      onSelectCell={onSelectCell}
      segment={activeScope.segment ?? null}
      onSelectSegment={onSelectSegment}
      model={activeScope.model ?? null}
      onSelectModel={onSelectModel}
      onSelectRequest={onSelectRequest}
      refreshToken={token}
    />
  );
  const view = render(element(refreshToken));
  return {
    ...view,
    budgetFeed,
    cellsFeed,
    onError,
    onSelectCell,
    onSelectSegment,
    onSelectModel,
    onSelectRequest,
    refreshToken,
    rerenderUsage: (token: number) => view.rerender(element(token)),
    rerenderUsageWithScope: (next: Partial<typeof scope>) => {
      Object.assign(activeScope, next);
      view.rerender(element(refreshToken));
    },
    rerenderUsageWithFeed: (feed: typeof cellsFeed) => {
      activeCellsFeed = feed;
      view.rerender(element(refreshToken));
    },
  };
}

function installFetch(
  response = makeUsageResponse(),
  processResponse: ProcessResponse | Error = makeProcessResponse(),
) {
  const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url.startsWith('/api/usage')) return jsonResponse(response);
    if (url === '/api/process') {
      if (processResponse instanceof Error) throw processResponse;
      return jsonResponse(processResponse);
    }
    return jsonResponse([]);
  });
  vi.stubGlobal('fetch', fetchMock);
  return fetchMock;
}

interface DeferredUsageRequest {
  url: string;
  signal: AbortSignal | null | undefined;
  respond: (response: UsageResponse) => void;
  fail: (error?: Error) => void;
}

/**
 * Hold every `/api/usage` request until the test releases it, so two in-flight
 * loads can be settled in any order. Process metadata and other endpoints
 * resolve immediately, like the page's other tests.
 */
function installDeferredUsage(options: { abortable?: boolean } = {}) {
  const pending: DeferredUsageRequest[] = [];
  const fetchMock = vi.fn(
    (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
      const url = String(input);
      if (url.startsWith('/api/usage')) {
        return new Promise<Response>((resolve, reject) => {
          const signal = init?.signal;
          const fail = (error: Error = new Error('usage request failed')) => reject(error);
          pending.push({
            url,
            signal,
            respond: (response) => resolve(jsonResponse(response)),
            fail,
          });
          if (!options.abortable || !signal) return;
          const abort = () => fail(new DOMException('Aborted', 'AbortError'));
          if (signal.aborted) abort();
          else signal.addEventListener('abort', abort, { once: true });
        });
      }
      if (url === '/api/process') return Promise.resolve(jsonResponse(makeProcessResponse()));
      return Promise.resolve(jsonResponse([]));
    },
  );
  vi.stubGlobal('fetch', fetchMock);
  return { fetchMock, pending };
}

/** A usage payload whose one request row is labeled so a race is visible. */
function withRequestLabel(label: string): UsageResponse {
  const base = makeUsageResponse();
  return makeUsageResponse({ byRequest: [{ ...base.byRequest[0]!, label }] });
}

/**
 * Override cache values and presence on every usage row while cost and turns
 * stay unchanged. A reported field records one report per turn; an unreported
 * one records none, so the display must not treat its value as a real zero.
 */
function cachePresenceResponse({
  cacheReadTokens,
  cacheWriteTokens,
  readReported,
  writeReported,
}: {
  cacheReadTokens: number;
  cacheWriteTokens: number;
  readReported: boolean;
  writeReported: boolean;
}): UsageResponse {
  const base = makeUsageResponse();
  const cache = (row: { turns: number }) => ({
    cacheReadTokens,
    cacheWriteTokens,
    cacheReadReportedTurns: readReported ? row.turns : 0,
    cacheWriteReportedTurns: writeReported ? row.turns : 0,
  });
  return {
    ...base,
    totals: { ...base.totals, ...cache(base.totals) },
    series: base.series.map((row) => ({ ...row, ...cache(row) })),
    byModel: base.byModel.map((row) => ({ ...row, ...cache(row) })),
    byCell: base.byCell.map((row) => ({ ...row, ...cache(row) })),
    byRequest: base.byRequest.map((row) => ({ ...row, ...cache(row) })),
    byCellSegment: base.byCellSegment.map((row) => ({ ...row, ...cache(row) })),
  };
}

function zeroCacheResponse(reported: boolean): UsageResponse {
  return cachePresenceResponse({
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    readReported: reported,
    writeReported: reported,
  });
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('UsagePage', () => {
  it('renders effective totals, the reported/estimated split, and all breakdown tables', async () => {
    installFetch();
    renderUsage();

    expect(await screen.findByText('Effective cost', undefined, { timeout: ASYNC_TIMEOUT_MS })).toBeInTheDocument();
    expect(screen.getAllByText('≈ $0.0160').length).toBeGreaterThan(0);
    expect(screen.getByText('reported $0.0120 · estimated $0.0040')).toBeInTheDocument();
    expect(screen.getByText('Total tokens')).toBeInTheDocument();
    expect(screen.getByText('By model')).toBeInTheDocument();
    expect(screen.getByText('Model A')).toBeInTheDocument();
    expect(screen.getByText('Model B')).toBeInTheDocument();
    expect(screen.getByText('By cell')).toBeInTheDocument();
    expect(screen.getAllByText('Alpha').length).toBeGreaterThan(0);
    expect(screen.getByText('Top requests')).toBeInTheDocument();
    expect(screen.getByText('A request')).toBeInTheDocument();
    expect(screen.getByText('By cell and process segment')).toBeInTheDocument();
    expect(screen.getByText('Implement')).toBeInTheDocument();
    expect(screen.getByText('1h 0m')).toBeInTheDocument();
    expect(screen.getByText('10m')).toBeInTheDocument();
    expect(screen.getAllByTitle(/estimated/).length).toBeGreaterThan(0);
  }, USAGE_TEST_TIMEOUT_MS);

  it('shows cache tokens and hit rate in the summary and every breakdown table', async () => {
    installFetch();
    renderUsage();

    expect(await screen.findByText('Cache read')).toBeInTheDocument();
    expect(screen.getByText('Cache write')).toBeInTheDocument();
    expect(screen.getByText('Cache hit rate')).toBeInTheDocument();
    expect(screen.getByTitle('10')).toBeInTheDocument();
    expect(screen.getByTitle('5')).toBeInTheDocument();
    expect(screen.getByTitle('10 ÷ (120 + 10 + 5) = 7.4%')).toBeInTheDocument();
    expect(screen.getAllByText('Cache R/W')).toHaveLength(4);
    expect(screen.getAllByText('Hit rate')).toHaveLength(4);
    expect(screen.getAllByText('10 / 5')).toHaveLength(5);
    expect(screen.getAllByText('7.4%')).toHaveLength(6);
  }, USAGE_TEST_TIMEOUT_MS);

  it('renders a provider-reported zero as 0%, not unknown', async () => {
    installFetch(zeroCacheResponse(true));
    renderUsage();

    expect(await screen.findByText('Cache hit rate')).toBeInTheDocument();
    expect(screen.getAllByText('0 / 0')).toHaveLength(5);
    expect(screen.getAllByText('0%')).toHaveLength(6);
    expect(screen.queryByText('7.4%')).not.toBeInTheDocument();
    expect(screen.getAllByText('≈ $0.0160').length).toBeGreaterThan(0);
  }, USAGE_TEST_TIMEOUT_MS);

  it('renders — when no turn reported cache fields, even with input tokens', async () => {
    installFetch(zeroCacheResponse(false));
    renderUsage();

    expect(await screen.findByText('Cache hit rate')).toBeInTheDocument();
    expect(screen.getAllByText('— / —')).toHaveLength(5);
    expect(screen.queryByText('0 / 0')).not.toBeInTheDocument();
    expect(screen.getByText('Cache read').nextElementSibling).toHaveTextContent('—');
    expect(screen.getByText('Cache write').nextElementSibling).toHaveTextContent('—');
    expect(await screen.findByTitle('No turn in this range reported cache reads')).toBeInTheDocument();
    expect(screen.getByTitle('No turn in this range reported cache writes')).toBeInTheDocument();
    expect(screen.queryByText('0%')).not.toBeInTheDocument();
    expect(screen.queryByText('7.4%')).not.toBeInTheDocument();
    expect(screen.getAllByText('≈ $0.0160').length).toBeGreaterThan(0);
  }, USAGE_TEST_TIMEOUT_MS);

  it('renders — for cache reads with no read report while showing reported writes', async () => {
    installFetch(
      cachePresenceResponse({
        cacheReadTokens: 0,
        cacheWriteTokens: 5,
        readReported: false,
        writeReported: true,
      }),
    );
    renderUsage();

    expect(await screen.findByText('Cache hit rate')).toBeInTheDocument();
    expect(screen.getAllByText('— / 5')).toHaveLength(5);
    expect(screen.getByText('Cache read').nextElementSibling).toHaveTextContent('—');
    expect(screen.getByText('Cache write').nextElementSibling).toHaveTextContent('5');
    expect(screen.getByText('Cache hit rate').nextElementSibling).toHaveTextContent('—');
    expect(screen.queryByText('0 / 0')).not.toBeInTheDocument();
    expect(screen.queryByText('0%')).not.toBeInTheDocument();
    expect(screen.getAllByText('≈ $0.0160').length).toBeGreaterThan(0);
  }, USAGE_TEST_TIMEOUT_MS);

  it('renders — for cache writes with no write report while keeping the read rate', async () => {
    installFetch(
      cachePresenceResponse({
        cacheReadTokens: 10,
        cacheWriteTokens: 0,
        readReported: true,
        writeReported: false,
      }),
    );
    renderUsage();

    expect(await screen.findByText('Cache hit rate')).toBeInTheDocument();
    expect(screen.getAllByText('10 / —')).toHaveLength(5);
    expect(screen.getByText('Cache read').nextElementSibling).toHaveTextContent('10');
    expect(screen.getByText('Cache write').nextElementSibling).toHaveTextContent('—');
    expect(screen.getByText('Cache hit rate').nextElementSibling).toHaveTextContent('7.7%');
    expect(screen.getAllByText('7.7%')).toHaveLength(6);
    expect(screen.queryByText('0%')).not.toBeInTheDocument();
    expect(screen.getAllByText('≈ $0.0160').length).toBeGreaterThan(0);
  }, USAGE_TEST_TIMEOUT_MS);

  it('shows unknown instead of zero when no turn is priced', async () => {
    const base = makeUsageResponse();
    installFetch({
      ...base,
      totals: {
        ...base.totals,
        costUsd: null,
        estimatedCostUsd: null,
        totalCostUsd: null,
        reportedCostTurns: 0,
        estimatedCostTurns: 0,
        unpricedTurns: 2,
        unknownCostTurns: 2,
      },
      byModel: [],
    });
    renderUsage();

    expect(await screen.findAllByText('unknown')).not.toHaveLength(0);
    expect(screen.queryByText('$0')).not.toBeInTheDocument();
  });

  it('shows current-month budget progress and lower-bound copy', async () => {
    installFetch();
    renderUsage();

    expect(await screen.findByText('Monthly budgets')).toBeInTheDocument();
    expect(screen.getByText(/warning at 80%/)).toBeInTheDocument();
    expect(screen.getByText(/At least \$85\.00 of \$100\.00/)).toBeInTheDocument();
  });

  it('marks a paused scope and explains the cap spend', async () => {
    installFetch();
    const { budgetFeed } = renderUsage({
      budgets: {
        ...BUDGETS,
        statuses: [
          {
            ...BUDGETS.statuses[0]!,
            paused: true,
            pauseReason: 'cap_reached',
            capSpendUsd: 100,
          },
        ],
        pauses: [
          {
            scope: 'overall',
            cellId: null,
            cellName: null,
            label: 'Overall',
            reason: 'cap_reached',
            periodStart: Date.UTC(2026, 10, 1),
            periodEnd: Date.UTC(2026, 11, 1),
            budgetUsd: 100,
            spendUsd: 100,
            spendIsLowerBound: false,
            unpricedTurns: 0,
            percentUsed: 100,
          },
        ],
      },
    });

    expect(await screen.findByText('paused', undefined, { timeout: ASYNC_TIMEOUT_MS })).toBeInTheDocument();
    expect(screen.getByText(/in-flight turns were stopped at \$100\.00 cap spend/)).toBeInTheDocument();
    expect(screen.queryByText(/budgets never stop work/i)).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Snooze overall spend' }));
    expect(budgetFeed.snooze).toHaveBeenCalledWith({ scope: 'overall', minutes: 60 });
  }, USAGE_TEST_TIMEOUT_MS);

  it('shows an active override and can end it from the budget card', async () => {
    installFetch();
    const overrideExpiresAt = Date.UTC(2026, 10, 15, 13);
    const { budgetFeed } = renderUsage({
      budgets: {
        ...BUDGETS,
        statuses: [
          {
            ...BUDGETS.statuses[0]!,
            paused: true,
            capSpendUsd: 100,
            overrideId: 'o1',
            overrideExpiresAt,
          },
        ],
        overrides: [
          {
            id: 'o1',
            scope: 'overall',
            cellId: null,
            cellName: null,
            periodStart: Date.UTC(2026, 10, 1),
            createdAt: Date.UTC(2026, 10, 15, 12),
            updatedAt: Date.UTC(2026, 10, 15, 12),
            expiresAt: overrideExpiresAt,
            note: null,
            revokedAt: null,
          },
        ],
      },
    });

    expect(await screen.findByText('snoozed')).toBeInTheDocument();
    expect(await screen.findByText(/Override active until/)).toBeInTheDocument();
    expect(
      screen.getByText(/Cap reached; an override is admitting new work until/),
    ).toBeInTheDocument();
    expect(screen.queryByText(/in-flight turns were stopped/)).not.toBeInTheDocument();
    fireEvent.click(
      screen.getByRole('button', { name: 'End override for overall spend' }),
    );
    expect(budgetFeed.revokeOverride).toHaveBeenCalledWith('o1');
  });

  it('explains a strict unknown-cost pause that an override is admitting', async () => {
    installFetch();
    renderUsage({
      budgets: {
        ...BUDGETS,
        statuses: [
          {
            ...BUDGETS.statuses[0]!,
            state: 'unknown',
            pauseOnUnknownCost: true,
            paused: true,
            pauseReason: 'unknown_cost',
            unpricedTurns: 2,
            unknownCostTurns: 2,
            overrideId: 'o1',
            overrideExpiresAt: Date.UTC(2026, 10, 15, 13),
          },
        ],
        overrides: [
          {
            id: 'o1',
            scope: 'overall',
            cellId: null,
            cellName: null,
            periodStart: Date.UTC(2026, 10, 1),
            createdAt: Date.UTC(2026, 10, 15, 12),
            updatedAt: Date.UTC(2026, 10, 15, 12),
            expiresAt: Date.UTC(2026, 10, 15, 13),
            note: null,
            revokedAt: null,
          },
        ],
      },
    });

    expect(await screen.findByText('snoozed')).toBeInTheDocument();
    expect(
      screen.getByText(
        /Cost is unknown: 2 unpriced turns, so cost cannot be verified; an override is admitting new work until/,
      ),
    ).toBeInTheDocument();
    expect(screen.queryByText(/New work is refused and in-flight turns were stopped/)).not.toBeInTheDocument();
  });

  it('explains a strict unknown-cost pause in the unknown state', async () => {
    installFetch();
    renderUsage({
      budgets: {
        ...BUDGETS,
        statuses: [
          {
            ...BUDGETS.statuses[0]!,
            state: 'unknown',
            pauseOnUnknownCost: true,
            paused: true,
            pauseReason: 'unknown_cost',
            unpricedTurns: 2,
            unknownCostTurns: 2,
            capSpendIsLowerBound: true,
          },
        ],
        pauses: [
          {
            scope: 'overall',
            cellId: null,
            cellName: null,
            label: 'Overall',
            reason: 'unknown_cost',
            periodStart: Date.UTC(2026, 10, 1),
            periodEnd: Date.UTC(2026, 11, 1),
            budgetUsd: 100,
            spendUsd: 5,
            spendIsLowerBound: true,
            unpricedTurns: 2,
            percentUsed: 5,
          },
        ],
      },
    });

    expect(await screen.findByText(/Spend unknown/)).toBeInTheDocument();
    expect(
      screen.getByText(/Paused: 2 unpriced turns, so cost cannot be verified/i),
    ).toBeInTheDocument();
    expect(screen.getByText(/strict caps pause while any turn is unpriced/i)).toBeInTheDocument();
  });

  it('does not show an all-unpriced budget as zero', async () => {
    installFetch();
    renderUsage({
      budgets: {
        ...BUDGETS,
        statuses: [
          {
            ...BUDGETS.statuses[0]!,
            spendUsd: 0,
            remainingUsd: 100,
            percentUsed: 0,
            pricedTurns: 0,
            unknownCostTurns: 2,
            state: 'unknown',
          },
        ],
      },
    });

    expect(await screen.findByText(/Spend unknown · 2 unpriced turns/)).toBeInTheDocument();
    expect(screen.queryByText('$0.00')).not.toBeInTheDocument();
    expect(screen.queryByText(/\(0%\)/)).not.toBeInTheDocument();
  });

  it('renders a lower bound when some turns remain unpriced', async () => {
    const base = makeUsageResponse();
    installFetch({
      ...base,
      totals: {
        ...base.totals,
        costUsd: 0.012,
        estimatedCostUsd: null,
        totalCostUsd: 0.012,
        reportedCostTurns: 1,
        estimatedCostTurns: 0,
        unpricedTurns: 1,
        unknownCostTurns: 1,
      },
    });
    renderUsage();

    expect(await screen.findAllByText('≥ $0.0120 · 1 unpriced')).not.toHaveLength(0);
    expect(screen.getByText('Unpriced turns')).toBeInTheDocument();
  });

  it('shows the retained raw window from the usage payload', async () => {
    const fetchMock = installFetch();
    renderUsage();

    expect(
      await screen.findByText(/Raw usage is kept for 90 days/),
    ).toBeInTheDocument();
    expect(
      screen.getByText(/Segment cycle time is kept for 90 days and is not rolled up\./),
    ).toBeInTheDocument();
    expect(screen.queryByText(/Retention last ran/)).not.toBeInTheDocument();
    const urls = fetchMock.mock.calls.map(([input]) => String(input));
    expect(urls.some((url) => url === '/api/config')).toBe(false);
  });

  it('shows when retention last ran and how many rows it pruned', async () => {
    const base = makeUsageResponse();
    installFetch({
      ...base,
      coverage: {
        rolledThrough: null,
        retentionDays: 90,
        lastPrune: { ranAt: Date.UTC(2026, 0, 2, 3, 4), deletedRows: 1204 },
      },
    });
    renderUsage();

    expect(await screen.findByText(/Raw usage is kept for 90 days/)).toBeInTheDocument();
    expect(
      screen.getByText(/Retention last ran .+ UTC and pruned 1,204 raw usage rows\./),
    ).toBeInTheDocument();
  });

  it('uses the singular row label for one pruned row', async () => {
    const base = makeUsageResponse();
    installFetch({
      ...base,
      coverage: {
        rolledThrough: null,
        retentionDays: 90,
        lastPrune: { ranAt: Date.UTC(2026, 0, 2, 3, 4), deletedRows: 1 },
      },
    });
    renderUsage();

    expect(await screen.findByText(/and pruned 1 raw usage row\./)).toBeInTheDocument();
    expect(
      screen.queryByText(/and pruned 1 raw usage rows\./),
    ).not.toBeInTheDocument();
  });

  it('reports a pass that pruned nothing', async () => {
    const base = makeUsageResponse();
    installFetch({
      ...base,
      coverage: {
        rolledThrough: null,
        retentionDays: 90,
        lastPrune: { ranAt: Date.UTC(2026, 0, 2, 3, 4), deletedRows: 0 },
      },
    });
    renderUsage();

    expect(await screen.findByText(/and pruned 0 raw usage rows\./)).toBeInTheDocument();
  });

  it('hides the run evidence when retention is disabled', async () => {
    const base = makeUsageResponse();
    installFetch({
      ...base,
      coverage: {
        rolledThrough: null,
        retentionDays: 0,
        lastPrune: { ranAt: Date.UTC(2026, 0, 2, 3, 4), deletedRows: 12 },
      },
    });
    renderUsage();

    expect(await screen.findByText(/Usage history is kept indefinitely\./)).toBeInTheDocument();
    expect(
      screen.getByText(/Segment cycle time is kept indefinitely\./),
    ).toBeInTheDocument();
    expect(screen.queryByText(/Retention last ran/)).not.toBeInTheDocument();
  });

  it('shows daily rollup coverage and finite retention', async () => {
    const base = makeUsageResponse();
    installFetch({
      ...base,
      coverage: { rolledThrough: Date.UTC(2026, 0, 1), retentionDays: 90, lastPrune: null },
    });
    renderUsage();

    expect(await screen.findByText(/Daily totals preserve history before/)).toBeInTheDocument();
    expect(screen.getByText(/Raw retention is 90 days\./)).toBeInTheDocument();
    expect(
      screen.getByText(/Segment cycle time is kept for 90 days and is not rolled up\./),
    ).toBeInTheDocument();
  });

  it('shows daily rollup coverage and indefinite retention', async () => {
    const base = makeUsageResponse();
    installFetch({
      ...base,
      coverage: { rolledThrough: Date.UTC(2026, 0, 1), retentionDays: 0, lastPrune: null },
    });
    renderUsage();

    expect(await screen.findByText(/Daily totals preserve history before/)).toBeInTheDocument();
    expect(screen.getByText(/kept indefinitely/)).toBeInTheDocument();
    expect(
      screen.getByText(/Segment cycle time is kept indefinitely\./),
    ).toBeInTheDocument();
  });

  it('keeps usage and coverage readable without any config request', async () => {
    const base = makeUsageResponse();
    const fetchMock = installFetch({
      ...base,
      coverage: { rolledThrough: Date.UTC(2026, 0, 1), retentionDays: 0, lastPrune: null },
    });
    renderUsage();

    expect(await screen.findByText('Effective cost')).toBeInTheDocument();
    expect(screen.getByText(/Daily totals preserve history before/)).toBeInTheDocument();
    const urls = fetchMock.mock.calls.map(([input]) => String(input));
    expect(urls.some((url) => url === '/api/config')).toBe(false);
  });

  it('says history is kept indefinitely when retention is disabled', async () => {
    installFetch({
      ...makeUsageResponse(),
      coverage: { rolledThrough: null, retentionDays: 0, lastPrune: null },
    });
    renderUsage();

    expect(await screen.findByText(/Usage history is kept indefinitely\./)).toBeInTheDocument();
    expect(
      screen.getByText(/Segment cycle time is kept indefinitely\./),
    ).toBeInTheDocument();
  });

  it('refetches with hour buckets when the range changes', async () => {
    const fetchMock = installFetch();
    renderUsage();
    await screen.findByText('Effective cost');

    fireEvent.click(screen.getByText('24h'));

    await waitFor(() => {
      const urls = fetchMock.mock.calls.map(([input]) => String(input));
      expect(urls.some((url) => url.includes('/api/usage?') && url.includes('bucket=hour'))).toBe(
        true,
      );
      const hourly = urls.find(
        (url) => url.includes('/api/usage?') && url.includes('bucket=hour'),
      ) ?? '';
      expect(hourly).toContain('from=');
      expect(hourly).toContain('to=');
    });
  });

  it('reloads the scoped breakdown in place when the refresh token changes', async () => {
    const base = makeUsageResponse();
    const renamed = makeUsageResponse({
      byRequest: [{ ...base.byRequest[0]!, label: 'Renamed request' }],
    });
    const usageUrls: string[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.startsWith('/api/usage')) {
          usageUrls.push(url);
          return jsonResponse(usageUrls.length >= 3 ? renamed : base);
        }
        if (url === '/api/process') return jsonResponse(makeProcessResponse());
        return jsonResponse([]);
      }),
    );

    const view = renderUsage({}, vi.fn(), makeCellsFeed({ cells: CELLS }), {
      cellId: 'cell-1',
      segment: 'review',
      refreshToken: 0,
    });

    expect(
      await screen.findByRole('button', { name: 'Open request A request' }),
    ).toBeInTheDocument();
    expect(usageUrls).toHaveLength(1);
    expect(usageUrls[0]).toContain('cellId=cell-1');
    expect(usageUrls[0]).toContain('segment=review');
    expect(usageUrls[0]).toContain('bucket=day');

    fireEvent.click(screen.getByRole('button', { name: '24h' }));
    await waitFor(() => expect(usageUrls).toHaveLength(2));
    expect(usageUrls[1]).toContain('bucket=hour');
    expect(
      screen.getByRole('button', { name: 'Open request A request' }),
    ).toBeInTheDocument();

    view.rerenderUsage(1);

    expect(
      await screen.findByRole('button', { name: 'Open request Renamed request' }),
    ).toBeInTheDocument();
    expect(usageUrls).toHaveLength(3);
    expect(usageUrls[2]).toContain('cellId=cell-1');
    expect(usageUrls[2]).toContain('segment=review');
    expect(usageUrls[2]).toContain('bucket=hour');
    expect(screen.getByLabelText('Filter usage by cell')).toHaveValue('cell-1');
    expect(screen.getByLabelText('Filter usage by process segment')).toHaveValue('review');
    expect(screen.queryByText('Loading usage...')).not.toBeInTheDocument();
  }, USAGE_TEST_TIMEOUT_MS);

  it('requests the shared focused cell and hands changes to the parent', async () => {
    const fetchMock = installFetch();
    const onSelectCell = vi.fn();
    renderUsage({}, vi.fn(), makeCellsFeed({ cells: CELLS }), {
      cellId: 'cell-1',
      onSelectCell,
    });
    await screen.findByText('Effective cost');

    expect(screen.getByLabelText('Filter usage by cell')).toHaveValue('cell-1');
    const urls = fetchMock.mock.calls.map(([input]) => String(input));
    expect(urls.some((url) => url.includes('cellId=cell-1'))).toBe(true);

    fireEvent.change(screen.getByLabelText('Filter usage by cell'), {
      target: { value: '' },
    });
    expect(onSelectCell).toHaveBeenCalledWith(null);
  });

  it('does not fetch budgets or the shared cell list itself', async () => {
    const fetchMock = installFetch();
    renderUsage();
    await screen.findByText('Monthly budgets');

    const urls = fetchMock.mock.calls.map(([input]) => String(input));
    expect(urls.some((url) => url === '/api/budgets')).toBe(false);
    expect(urls.some((url) => url === '/api/cells')).toBe(false);
  });

  it('falls back to all cells when the shared list is empty', async () => {
    installFetch();
    renderUsage({}, vi.fn(), makeCellsFeed({ cells: [] }));
    await screen.findByText('Effective cost');

    expect(screen.getByLabelText('Filter usage by cell')).toHaveValue('');
    expect(screen.getByRole('option', { name: 'All cells' })).toBeInTheDocument();
    expect(screen.queryByRole('option', { name: 'Alpha' })).not.toBeInTheDocument();
    expect(screen.queryByLabelText('Filter usage by process segment')).not.toBeInTheDocument();
  });

  it('treats an empty cell id as all cells', async () => {
    const fetchMock = installFetch();
    renderUsage({}, vi.fn(), makeCellsFeed({ cells: CELLS }), { cellId: '' });
    await screen.findByText('Effective cost');

    const filter = screen.getByLabelText('Filter usage by cell');
    expect(filter).toHaveValue('');
    expect(screen.getByRole('option', { name: 'All cells' })).toBeInTheDocument();
    expect(
      within(filter)
        .getAllByRole('option')
        .filter((option) => (option as HTMLOptionElement).value === ''),
    ).toHaveLength(1);
    expect(screen.queryByRole('option', { name: /Unknown cell/ })).not.toBeInTheDocument();
    expect(screen.queryByTestId('usage-missing-cell')).not.toBeInTheDocument();
    expect(screen.getByTestId('usage-scope')).toHaveTextContent('Showing all cells.');
    expect(screen.queryByLabelText('Filter usage by process segment')).not.toBeInTheDocument();

    const usageUrls = fetchMock.mock.calls
      .map(([input]) => String(input))
      .filter((url) => url.startsWith('/api/usage'));
    expect(usageUrls).toHaveLength(1);
    expect(usageUrls[0]).not.toContain('cellId=');
  });

  it('shows the restored cell before the shared list loads', async () => {
    const fetchMock = installFetch();
    const view = renderUsage({}, vi.fn(), makeCellsFeed({ cells: [], loaded: false }), {
      cellId: 'cell-1',
    });
    await screen.findByText('Loading usage...');

    const filter = screen.getByLabelText('Filter usage by cell');
    expect(filter).toHaveValue('cell-1');
    expect(screen.getByRole('option', { name: 'Loading cell…' })).toBeInTheDocument();
    const usageCalls = () =>
      fetchMock.mock.calls.filter(([input]) => String(input).startsWith('/api/usage')).length;
    expect(usageCalls()).toBe(0);

    // A range change and a refresh are held too until the shared list settles.
    fireEvent.click(screen.getByRole('button', { name: '24h' }));
    view.rerenderUsage(1);
    expect(usageCalls()).toBe(0);
  });

  it('keeps the restored cell selected when the shared list arrives', async () => {
    const fetchMock = installFetch();
    const view = renderUsage({}, vi.fn(), makeCellsFeed({ cells: [], loaded: false }), {
      cellId: 'cell-1',
    });
    await screen.findByText('Loading usage...');
    expect(screen.getByLabelText('Filter usage by cell')).toHaveValue('cell-1');

    view.rerenderUsageWithFeed(makeCellsFeed({ cells: CELLS }));

    await screen.findByText('Effective cost');
    expect(screen.getByLabelText('Filter usage by cell')).toHaveValue('cell-1');
    expect(screen.getByRole('option', { name: 'Alpha' })).toBeInTheDocument();
    expect(screen.queryByRole('option', { name: 'Loading cell…' })).not.toBeInTheDocument();
    expect(screen.queryByRole('option', { name: 'Unknown cell (cell-1)' })).not.toBeInTheDocument();
    const usageUrls = fetchMock.mock.calls
      .map(([input]) => String(input))
      .filter((url) => url.startsWith('/api/usage'));
    expect(usageUrls).toHaveLength(1);
    expect(usageUrls[0]).toContain('cellId=cell-1');
  });

  it('loads a scoped cell best-effort when the shared list fails', async () => {
    const fetchMock = installFetch();
    renderUsage({}, vi.fn(), makeCellsFeed({ cells: [], loaded: false, error: 'boom' }), {
      cellId: 'cell-1',
    });

    await screen.findByText('Effective cost');
    const usageUrls = fetchMock.mock.calls
      .map(([input]) => String(input))
      .filter((url) => url.startsWith('/api/usage'));
    expect(usageUrls).toHaveLength(1);
    expect(usageUrls[0]).toContain('cellId=cell-1');
    expect(screen.getByRole('option', { name: 'Loading cell…' })).toBeInTheDocument();
  });

  it('keeps an unknown restored cell selected after the shared list loads', async () => {
    installFetch();
    renderUsage({}, vi.fn(), makeCellsFeed({ cells: [] }), { cellId: 'gone' });
    await screen.findByTestId('usage-missing-cell');

    const filter = screen.getByLabelText('Filter usage by cell');
    expect(filter).toHaveValue('gone');
    expect(screen.getByRole('option', { name: 'Unknown cell (gone)' })).toBeInTheDocument();
  });

  it('shows the deleted state and skips usage for a missing scoped cell', async () => {
    const onSelectCell = vi.fn();
    const fetchMock = vi.fn(async () => jsonResponse([]));
    vi.stubGlobal('fetch', fetchMock);

    const view = renderUsage({}, vi.fn(), makeCellsFeed({ cells: [] }), {
      cellId: 'gone',
      onSelectCell,
    });

    expect(await screen.findByTestId('usage-missing-cell')).toBeInTheDocument();
    expect(screen.getByText('This cell no longer exists')).toBeInTheDocument();
    expect(
      screen.getByText('It was deleted. Show all cells to browse the remaining cells.'),
    ).toBeInTheDocument();
    expect(screen.getByTestId('usage-scope')).toHaveTextContent('Unknown cell (gone).');
    expect(screen.queryByLabelText('Filter usage by process segment')).not.toBeInTheDocument();
    expect(screen.getByLabelText('Filter usage by cell')).toHaveValue('gone');
    expect(screen.getByRole('option', { name: 'Unknown cell (gone)' })).toBeInTheDocument();
    expect(screen.queryByText('Effective cost')).not.toBeInTheDocument();
    expect(screen.queryByText('Monthly budgets')).not.toBeInTheDocument();
    expect(screen.queryByText('Cost over time')).not.toBeInTheDocument();
    expect(fetchMock).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole('button', { name: '24h' }));
    view.rerenderUsage(1);
    expect(fetchMock).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole('button', { name: 'Show all cells' }));
    expect(onSelectCell).toHaveBeenCalledTimes(1);
    expect(onSelectCell).toHaveBeenCalledWith(null);
  });

  it('stops fetching when the focused cell is deleted after it rendered', async () => {
    const fetchMock = installFetch();
    const view = renderUsage({}, vi.fn(), makeCellsFeed({ cells: CELLS }), {
      cellId: 'cell-1',
    });

    await screen.findByText('Effective cost');
    const usageCalls = () =>
      fetchMock.mock.calls.filter(([input]) => String(input).startsWith('/api/usage')).length;
    expect(usageCalls()).toBe(1);

    view.rerenderUsageWithFeed(makeCellsFeed({ cells: [] }));

    expect(await screen.findByTestId('usage-missing-cell')).toBeInTheDocument();
    expect(screen.queryByText('Monthly budgets')).not.toBeInTheDocument();
    expect(screen.queryByText('Cost over time')).not.toBeInTheDocument();
    expect(usageCalls()).toBe(1);
  });

  it('ignores a slower response from a range the operator already left', async () => {
    const { pending } = installDeferredUsage();
    renderUsage();

    await waitFor(() => expect(pending).toHaveLength(1));
    await act(async () => {
      pending.shift()!.respond(makeUsageResponse());
    });
    expect(await screen.findByText('A request')).toBeInTheDocument();

    fireEvent.click(screen.getByText('24h'));
    fireEvent.click(screen.getByText('30d'));
    await waitFor(() => expect(pending).toHaveLength(2));
    const [stale, newest] = pending.splice(0);
    expect(stale!.url).toContain('bucket=hour');
    expect(newest!.url).toContain('bucket=day');

    await act(async () => {
      newest!.respond(withRequestLabel('Fresh request'));
    });
    expect(await screen.findByText('Fresh request')).toBeInTheDocument();

    await act(async () => {
      stale!.respond(withRequestLabel('Stale request'));
    });
    expect(screen.getByText('Fresh request')).toBeInTheDocument();
    expect(screen.queryByText('Stale request')).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: '30d' })).toHaveClass('text-zinc-100');
    expect(screen.queryByText('Refreshing...')).not.toBeInTheDocument();
  }, USAGE_TEST_TIMEOUT_MS);

  it('ignores a slower response after the operator switches cells away and back', async () => {
    const { pending } = installDeferredUsage();
    const cells = makeCellsFeed({ cells: [...CELLS, CELL_B] });
    const view = renderUsage({}, vi.fn(), cells, { cellId: 'cell-1' });

    await waitFor(() => expect(pending).toHaveLength(1));
    const initial = pending.shift()!;
    expect(initial.url).toContain('cellId=cell-1');
    await act(async () => {
      initial.respond(makeUsageResponse());
    });
    expect(await screen.findByText('A request')).toBeInTheDocument();

    view.rerenderUsageWithScope({ cellId: 'cell-2' });
    view.rerenderUsageWithScope({ cellId: 'cell-1' });
    await waitFor(() => expect(pending).toHaveLength(2));
    const beta = pending.shift()!;
    const alphaFresh = pending.shift()!;
    expect(beta.url).toContain('cellId=cell-2');
    expect(alphaFresh.url).toContain('cellId=cell-1');

    await act(async () => {
      alphaFresh.respond(withRequestLabel('Alpha fresh'));
    });
    expect(await screen.findByText('Alpha fresh')).toBeInTheDocument();

    await act(async () => {
      beta.respond(withRequestLabel('Beta payload'));
    });
    expect(screen.getByText('Alpha fresh')).toBeInTheDocument();
    expect(screen.queryByText('Beta payload')).not.toBeInTheDocument();
    expect(screen.getByLabelText('Filter usage by cell')).toHaveValue('cell-1');
    expect(screen.getByTestId('usage-scope')).toHaveTextContent('Showing Alpha.');
    expect(screen.queryByText('Refreshing...')).not.toBeInTheDocument();
  }, USAGE_TEST_TIMEOUT_MS);

  it('ignores a failed request that a newer range replaced', async () => {
    const onError = vi.fn();
    const { pending } = installDeferredUsage();
    renderUsage({}, onError);

    await waitFor(() => expect(pending).toHaveLength(1));
    await act(async () => {
      pending.shift()!.respond(makeUsageResponse());
    });
    expect(await screen.findByText('A request')).toBeInTheDocument();

    fireEvent.click(screen.getByText('24h'));
    fireEvent.click(screen.getByText('30d'));
    await waitFor(() => expect(pending).toHaveLength(2));
    const [stale, newest] = pending.splice(0);
    expect(stale!.url).toContain('bucket=hour');
    expect(newest!.url).toContain('bucket=day');

    await act(async () => {
      stale!.fail();
    });
    expect(onError).not.toHaveBeenCalled();
    expect(screen.getByText('Refreshing...')).toBeInTheDocument();
    expect(screen.getByText('A request')).toBeInTheDocument();

    await act(async () => {
      newest!.respond(withRequestLabel('Fresh request'));
    });
    expect(await screen.findByText('Fresh request')).toBeInTheDocument();
    expect(screen.queryByText('Refreshing...')).not.toBeInTheDocument();
    expect(onError).not.toHaveBeenCalled();
  }, USAGE_TEST_TIMEOUT_MS);

  it('ignores a response for a cell deleted while its request was in flight', async () => {
    const onError = vi.fn();
    const { pending } = installDeferredUsage();
    const view = renderUsage({}, onError, makeCellsFeed({ cells: CELLS }), {
      cellId: 'cell-1',
    });

    await waitFor(() => expect(pending).toHaveLength(1));
    const inFlight = pending.shift()!;

    view.rerenderUsageWithFeed(makeCellsFeed({ cells: [] }));
    expect(await screen.findByTestId('usage-missing-cell')).toBeInTheDocument();
    expect(inFlight.signal?.aborted).toBe(true);

    await act(async () => {
      inFlight.fail();
    });
    expect(onError).not.toHaveBeenCalled();
    expect(screen.getByTestId('usage-missing-cell')).toBeInTheDocument();
  }, USAGE_TEST_TIMEOUT_MS);

  it('aborts a superseded usage request and keeps the newest load in control', async () => {
    const onError = vi.fn();
    const { pending } = installDeferredUsage({ abortable: true });
    renderUsage({}, onError);

    await waitFor(() => expect(pending).toHaveLength(1));
    await act(async () => {
      pending[0]!.respond(makeUsageResponse());
    });
    expect(await screen.findByText('A request')).toBeInTheDocument();

    fireEvent.click(screen.getByText('24h'));
    await waitFor(() => expect(pending).toHaveLength(2));
    fireEvent.click(screen.getByText('30d'));
    await waitFor(() => expect(pending).toHaveLength(3));
    const [hour, day] = pending.slice(1);
    expect(hour!.signal?.aborted).toBe(true);
    expect(day!.signal?.aborted).toBe(false);
    await act(async () => {
      await Promise.resolve();
    });
    expect(onError).not.toHaveBeenCalled();
    expect(screen.getByText('Refreshing...')).toBeInTheDocument();

    await act(async () => {
      day!.respond(withRequestLabel('Fresh request'));
    });
    expect(await screen.findByText('Fresh request')).toBeInTheDocument();
    expect(screen.queryByText('Refreshing...')).not.toBeInTheDocument();
    expect(onError).not.toHaveBeenCalled();
  }, USAGE_TEST_TIMEOUT_MS);

  it('aborts the active usage request on unmount and ignores a late success', async () => {
    const onError = vi.fn();
    const { pending } = installDeferredUsage();
    const { unmount } = renderUsage({}, onError);

    await waitFor(() => expect(pending).toHaveLength(1));
    unmount();
    expect(pending[0]?.signal?.aborted).toBe(true);
    await act(async () => {
      pending[0]!.respond(withRequestLabel('Late request'));
      await Promise.resolve();
    });
    expect(onError).not.toHaveBeenCalled();
  }, USAGE_TEST_TIMEOUT_MS);

  it('labels an inherited cell from the global process template', async () => {
    const process = makeProcessResponse();
    const customGlobal: ProcessResponse = {
      ...process,
      segments: process.segments.map((segment) =>
        segment.id === 'implement' ? { ...segment, label: 'Build' } : segment,
      ),
    };
    const fetchMock = installFetch(makeUsageResponse(), customGlobal);
    renderUsage({}, vi.fn(), makeCellsFeed({ cells: CELLS }), {
      cellId: 'cell-1',
      segment: 'implement',
    });

    expect(await screen.findByText('Effective cost')).toBeInTheDocument();
    expect(await screen.findByRole('option', { name: 'Build' })).toBeInTheDocument();
    expect(screen.getByTestId('usage-scope')).toHaveTextContent('Showing Alpha · Build.');
    expect(
      await screen.findByRole('button', { name: 'Scope usage to Alpha · Build' }),
    ).toBeInTheDocument();
    const urls = fetchMock.mock.calls.map(([input]) => String(input));
    expect(urls).toContain('/api/process');
  });

  it('keeps a cell-owned segment label and skips the global process fetch', async () => {
    const process = makeProcessResponse();
    const customGlobal: ProcessResponse = {
      ...process,
      segments: process.segments.map((segment) =>
        segment.id === 'implement' ? { ...segment, label: 'Global Build' } : segment,
      ),
    };
    const customCell: CellDetail = {
      ...CELLS[0]!,
      process: {
        version: process.version,
        segments: process.segments.map((segment) =>
          segment.id === 'implement' ? { ...segment, label: 'Cell Build' } : segment,
        ),
      },
    };
    const fetchMock = installFetch(makeUsageResponse(), customGlobal);
    renderUsage({}, vi.fn(), makeCellsFeed({ cells: [customCell] }), {
      cellId: customCell.id,
    });

    expect(await screen.findByText('Effective cost')).toBeInTheDocument();
    expect(screen.getByRole('option', { name: 'Cell Build' })).toBeInTheDocument();
    expect(screen.queryByRole('option', { name: 'Global Build' })).not.toBeInTheDocument();
    expect(
      await screen.findByRole('button', { name: 'Scope usage to Alpha · Cell Build' }),
    ).toHaveTextContent('Cell Build');
    const urls = fetchMock.mock.calls.map(([input]) => String(input));
    expect(urls).not.toContain('/api/process');
  });

  it('uses each cell segment label in the all-cells table', async () => {
    const process = makeProcessResponse();
    const customGlobal: ProcessResponse = {
      ...process,
      segments: process.segments.map((segment) =>
        segment.id === 'implement' ? { ...segment, label: 'Ship' } : segment,
      ),
    };
    const alpha: CellDetail = {
      ...CELLS[0]!,
      process: {
        version: process.version,
        segments: process.segments.map((segment) =>
          segment.id === 'implement' ? { ...segment, label: 'Build' } : segment,
        ),
      },
    };
    const beta: CellDetail = { ...CELLS[0]!, id: 'cell-2', name: 'Beta' };
    const implement = makeUsageResponse().byCellSegment[0]!;
    installFetch(
      makeUsageResponse({
        byCellSegment: [
          implement,
          { ...implement, key: 'cell-2:implement', cellId: 'cell-2', cellLabel: 'Beta' },
        ],
      }),
      customGlobal,
    );
    const onSelectCell = vi.fn();
    const onSelectSegment = vi.fn();
    renderUsage({}, vi.fn(), makeCellsFeed({ cells: [alpha, beta] }), {
      onSelectCell,
      onSelectSegment,
    });
    await screen.findByText('Effective cost');

    const build = await screen.findByRole('button', {
      name: 'Scope usage to Alpha · Build',
    });
    const ship = await screen.findByRole('button', {
      name: 'Scope usage to Beta · Ship',
    });
    expect(build).toHaveTextContent('Build');
    expect(ship).toHaveTextContent('Ship');

    fireEvent.click(ship);
    expect(onSelectCell).toHaveBeenCalledWith('cell-2');
    expect(onSelectSegment).toHaveBeenCalledWith('implement');
  }, USAGE_TEST_TIMEOUT_MS);

  it('does not fetch the global process when every cell owns its policy', async () => {
    const process = makeProcessResponse();
    const customCell: CellDetail = {
      ...CELLS[0]!,
      process: {
        version: process.version,
        segments: process.segments.map((segment) =>
          segment.id === 'implement' ? { ...segment, label: 'Build' } : segment,
        ),
      },
    };
    const fetchMock = installFetch();
    renderUsage({}, vi.fn(), makeCellsFeed({ cells: [customCell] }));
    await screen.findByText('Effective cost');

    expect(
      await screen.findByRole('button', { name: 'Scope usage to Alpha · Build' }),
    ).toHaveTextContent('Build');
    const urls = fetchMock.mock.calls.map(([input]) => String(input));
    expect(urls).not.toContain('/api/process');
  }, USAGE_TEST_TIMEOUT_MS);

  it('uses the global label for a missing cell without making it scopeable', async () => {
    const process = makeProcessResponse();
    const customGlobal: ProcessResponse = {
      ...process,
      segments: process.segments.map((segment) =>
        segment.id === 'implement' ? { ...segment, label: 'Build' } : segment,
      ),
    };
    const implement = makeUsageResponse().byCellSegment[0]!;
    installFetch(
      makeUsageResponse({
        byCellSegment: [
          implement,
          {
            ...implement,
            key: 'ghost:implement',
            cellId: 'ghost',
            cellLabel: 'Ghost',
          },
        ],
      }),
      customGlobal,
    );
    renderUsage({}, vi.fn(), makeCellsFeed({ cells: CELLS }));
    await screen.findByText('Effective cost');

    expect(
      await screen.findByRole('button', { name: 'Scope usage to Alpha · Build' }),
    ).toHaveTextContent('Build');
    expect(screen.queryByRole('button', { name: /Ghost/ })).not.toBeInTheDocument();
    expect(screen.getAllByText('Build')).toHaveLength(2);
  }, USAGE_TEST_TIMEOUT_MS);

  it('falls back to canonical segment labels when the global process fails', async () => {
    installFetch(makeUsageResponse(), new Error('process unavailable'));
    renderUsage({}, vi.fn(), makeCellsFeed({ cells: CELLS }), {
      cellId: 'cell-1',
    });

    expect(await screen.findByText('Effective cost')).toBeInTheDocument();
    expect(await screen.findByRole('option', { name: 'Implement' })).toBeInTheDocument();
    expect(
      await screen.findByRole('button', { name: 'Scope usage to Alpha · Implement' }),
    ).toBeInTheDocument();
  });

  it('uses a cell-owned segment label in the table and its accessible name', async () => {
    const process = makeProcessResponse();
    const customCell: CellDetail = {
      ...CELLS[0]!,
      process: {
        version: process.version,
        segments: process.segments.map((segment) =>
          segment.id === 'implement' ? { ...segment, label: 'Build' } : segment,
        ),
      },
    };
    const fetchMock = installFetch();
    const onSelectCell = vi.fn();
    const onSelectSegment = vi.fn();
    renderUsage({}, vi.fn(), makeCellsFeed({ cells: [customCell] }), {
      onSelectCell,
      onSelectSegment,
    });
    await screen.findByText('Effective cost');

    const button = screen.getByRole('button', { name: 'Scope usage to Alpha · Build' });
    expect(button).toHaveTextContent('Build');
    expect(
      screen.queryByRole('button', { name: 'Scope usage to Alpha · Implement' }),
    ).not.toBeInTheDocument();

    fireEvent.click(button);
    expect(onSelectCell).toHaveBeenCalledWith(customCell.id);
    expect(onSelectSegment).toHaveBeenCalledWith('implement');

    const urls = fetchMock.mock.calls.map(([input]) => String(input));
    expect(urls).not.toContain('/api/process');
  });

  it('uses an inherited global segment label in the all-cells table', async () => {
    const process = makeProcessResponse();
    const customGlobal: ProcessResponse = {
      ...process,
      segments: process.segments.map((segment) =>
        segment.id === 'implement' ? { ...segment, label: 'Build' } : segment,
      ),
    };
    const fetchMock = installFetch(makeUsageResponse(), customGlobal);
    renderUsage({}, vi.fn(), makeCellsFeed({ cells: CELLS }));
    await screen.findByText('Effective cost');

    const button = await screen.findByRole('button', {
      name: 'Scope usage to Alpha · Build',
    });
    expect(button).toHaveTextContent('Build');

    const urls = fetchMock.mock.calls.map(([input]) => String(input));
    expect(urls).toContain('/api/process');
  });

  it('lists cell segment labels plus unattributed and forwards the selection', async () => {
    const process = makeProcessResponse();
    const customCell: CellDetail = {
      ...CELLS[0]!,
      process: {
        version: process.version,
        segments: process.segments.map((segment) =>
          segment.id === 'implement' ? { ...segment, label: 'Build' } : segment,
        ),
      },
    };
    const onSelectSegment = vi.fn();
    installFetch();
    renderUsage({}, vi.fn(), makeCellsFeed({ cells: [customCell] }), {
      cellId: customCell.id,
      onSelectSegment,
    });
    await screen.findByText('Effective cost');

    const select = screen.getByLabelText('Filter usage by process segment');
    expect(select).toHaveValue('');
    expect(screen.getByRole('option', { name: 'Build' })).toBeInTheDocument();
    expect(
      screen.getByRole('option', { name: 'Unattributed (outside pipeline)' }),
    ).toBeInTheDocument();

    fireEvent.change(select, { target: { value: 'implement' } });
    expect(onSelectSegment).toHaveBeenCalledWith('implement');
  });

  it('requests the selected segment and explains the budget scope', async () => {
    const fetchMock = installFetch();
    renderUsage({}, vi.fn(), makeCellsFeed({ cells: CELLS }), {
      cellId: 'cell-1',
      segment: 'review',
    });
    await screen.findByText('Effective cost');

    expect(screen.getByLabelText('Filter usage by process segment')).toHaveValue('review');
    expect(screen.getByTestId('usage-scope')).toHaveTextContent('Showing Alpha · Review.');
    expect(
      screen.getByText(/Monthly budgets are tracked per cell and overall/),
    ).toBeInTheDocument();
    const urls = fetchMock.mock.calls.map(([input]) => String(input));
    expect(urls.some((url) => url.includes('cellId=cell-1') && url.includes('segment=review'))).toBe(
      true,
    );
  });

  it('scopes usage from a cell row and treats the whole row as the control', async () => {
    installFetch();
    const onSelectCell = vi.fn();
    const onSelectSegment = vi.fn();
    renderUsage({}, vi.fn(), makeCellsFeed({ cells: CELLS }), {
      onSelectCell,
      onSelectSegment,
    });
    await screen.findByText('Effective cost');

    const button = screen.getByRole('button', { name: 'Scope usage to Alpha' });
    fireEvent.click(button);
    expect(onSelectCell).toHaveBeenCalledWith('cell-1');
    expect(onSelectSegment).not.toHaveBeenCalled();

    onSelectCell.mockClear();
    fireEvent.click(button.closest('tr')!);
    expect(onSelectCell).toHaveBeenCalledWith('cell-1');
    expect(onSelectSegment).not.toHaveBeenCalled();
  }, USAGE_TEST_TIMEOUT_MS);

  it('does nothing when the focused cell row is already the whole scope', async () => {
    installFetch();
    const onSelectCell = vi.fn();
    const onSelectSegment = vi.fn();
    renderUsage({}, vi.fn(), makeCellsFeed({ cells: CELLS }), {
      cellId: 'cell-1',
      onSelectCell,
      onSelectSegment,
    });
    await screen.findByText('Effective cost');

    fireEvent.click(screen.getByRole('button', { name: 'Scope usage to Alpha' }));
    expect(onSelectCell).not.toHaveBeenCalled();
    expect(onSelectSegment).not.toHaveBeenCalled();
  }, USAGE_TEST_TIMEOUT_MS);

  it('clears an active segment when its cell row is clicked', async () => {
    installFetch();
    const onSelectCell = vi.fn();
    const onSelectSegment = vi.fn();
    renderUsage({}, vi.fn(), makeCellsFeed({ cells: CELLS }), {
      cellId: 'cell-1',
      segment: 'review',
      onSelectCell,
      onSelectSegment,
    });
    await screen.findByText('Effective cost');

    fireEvent.click(screen.getByRole('button', { name: 'Scope usage to Alpha' }));
    expect(onSelectCell).toHaveBeenCalledWith('cell-1');
    expect(onSelectSegment).not.toHaveBeenCalled();
  }, USAGE_TEST_TIMEOUT_MS);

  it('scopes to a cell and segment from the segment table, including unattributed', async () => {
    const base = makeUsageResponse();
    const implement = base.byCellSegment[0]!;
    installFetch(
      makeUsageResponse({
        byCellSegment: [
          implement,
          {
            ...implement,
            key: 'cell-1:',
            label: 'Unattributed',
            segment: null,
            wallMs: 0,
            activeMs: 0,
          },
        ],
      }),
    );
    const onSelectCell = vi.fn();
    const onSelectSegment = vi.fn();
    renderUsage({}, vi.fn(), makeCellsFeed({ cells: CELLS }), {
      onSelectCell,
      onSelectSegment,
    });
    await screen.findByText('Effective cost');

    fireEvent.click(
      screen.getByRole('button', { name: 'Scope usage to Alpha · Implement' }),
    );
    expect(onSelectCell).toHaveBeenCalledWith('cell-1');
    expect(onSelectSegment).toHaveBeenCalledWith('implement');

    onSelectCell.mockClear();
    onSelectSegment.mockClear();
    fireEvent.click(
      screen.getByRole('button', { name: 'Scope usage to Alpha · Unattributed' }),
    );
    expect(onSelectCell).toHaveBeenCalledWith('cell-1');
    expect(onSelectSegment).toHaveBeenCalledWith('unattributed');
  }, USAGE_TEST_TIMEOUT_MS);

  it('does not refetch the active cell and segment pair', async () => {
    installFetch();
    const onSelectCell = vi.fn();
    const onSelectSegment = vi.fn();
    renderUsage({}, vi.fn(), makeCellsFeed({ cells: CELLS }), {
      cellId: 'cell-1',
      segment: 'implement',
      onSelectCell,
      onSelectSegment,
    });
    await screen.findByText('Effective cost');

    fireEvent.click(
      screen.getByRole('button', { name: 'Scope usage to Alpha · Implement' }),
    );
    expect(onSelectCell).not.toHaveBeenCalled();
    expect(onSelectSegment).not.toHaveBeenCalled();
  }, USAGE_TEST_TIMEOUT_MS);

  it('leaves unassigned and deleted cells inert', async () => {
    const base = makeUsageResponse();
    const alpha = base.byCell[0]!;
    const implement = base.byCellSegment[0]!;
    installFetch(
      makeUsageResponse({
        byCell: [
          { ...alpha, key: '', label: 'Unassigned' },
          { ...alpha, key: 'ghost', label: 'Ghost' },
        ],
        byCellSegment: [
          { ...implement, key: ':implement', cellId: '', cellLabel: 'Unassigned' },
          {
            ...implement,
            key: 'ghost:implement',
            cellId: 'ghost',
            cellLabel: 'Ghost',
          },
        ],
      }),
    );
    const onSelectCell = vi.fn();
    const onSelectSegment = vi.fn();
    renderUsage({}, vi.fn(), makeCellsFeed({ cells: [] }), {
      onSelectCell,
      onSelectSegment,
    });
    await screen.findByText('Effective cost');

    expect(
      screen.queryByRole('button', { name: /^Scope usage to (?!model )/ }),
    ).not.toBeInTheDocument();
    fireEvent.click(screen.getAllByText('Unassigned')[0]!);
    fireEvent.click(screen.getAllByText('Ghost')[0]!);
    expect(onSelectCell).not.toHaveBeenCalled();
    expect(onSelectSegment).not.toHaveBeenCalled();
  }, USAGE_TEST_TIMEOUT_MS);

  it('scopes usage from a By model row and treats the whole row as the control', async () => {
    installFetch();
    const onSelectModel = vi.fn();
    renderUsage({}, vi.fn(), makeCellsFeed({ cells: CELLS }), { onSelectModel });
    await screen.findByText('Effective cost');

    const button = screen.getByRole('button', { name: 'Scope usage to model Model A' });
    fireEvent.click(button);
    expect(onSelectModel).toHaveBeenCalledWith('model-a');

    onSelectModel.mockClear();
    fireEvent.click(button.closest('tr')!);
    expect(onSelectModel).toHaveBeenCalledWith('model-a');
  }, USAGE_TEST_TIMEOUT_MS);

  it('does nothing when the active model row is clicked', async () => {
    installFetch();
    const onSelectModel = vi.fn();
    renderUsage({}, vi.fn(), makeCellsFeed({ cells: CELLS }), {
      model: 'model-a',
      onSelectModel,
    });
    await screen.findByText('Effective cost');

    fireEvent.click(screen.getByRole('button', { name: 'Scope usage to model Model A' }));
    expect(onSelectModel).not.toHaveBeenCalled();
  }, USAGE_TEST_TIMEOUT_MS);

  it('shows and clears the active model scope while keeping cell and segment', async () => {
    const fetchMock = installFetch();
    const onSelectModel = vi.fn();
    const onSelectCell = vi.fn();
    const onSelectSegment = vi.fn();
    renderUsage({}, vi.fn(), makeCellsFeed({ cells: CELLS }), {
      cellId: 'cell-1',
      segment: 'review',
      model: 'model-a',
      onSelectCell,
      onSelectSegment,
      onSelectModel,
    });
    await screen.findByText('Effective cost');

    expect(screen.getByTestId('usage-scope')).toHaveTextContent(
      'Showing Alpha · Review · model model-a.',
    );
    const urls = fetchMock.mock.calls.map(([input]) => String(input));
    expect(
      urls.some(
        (url) =>
          url.includes('cellId=cell-1') &&
          url.includes('segment=review') &&
          url.includes('model=model-a'),
      ),
    ).toBe(true);
    expect(
      screen.getByText(/active Usage filters do\s+not change budget status/),
    ).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Clear model filter' }));
    expect(onSelectModel).toHaveBeenCalledWith(null);
    expect(onSelectCell).not.toHaveBeenCalled();
    expect(onSelectSegment).not.toHaveBeenCalled();
  }, USAGE_TEST_TIMEOUT_MS);

  it('scopes the unknown model from an empty key and keeps it clearable', async () => {
    const base = makeUsageResponse();
    installFetch({
      ...base,
      byModel: [{ ...base.byModel[0]!, key: '', label: 'Unknown model' }],
    });
    const onSelectModel = vi.fn();
    renderUsage({}, vi.fn(), makeCellsFeed({ cells: CELLS }), {
      model: '',
      onSelectModel,
    });
    await screen.findByText('Effective cost');

    expect(screen.getByTestId('usage-scope')).toHaveTextContent(
      'Showing all cells · model Unknown model.',
    );
    fireEvent.click(
      screen.getByRole('button', { name: 'Scope usage to model Unknown model' }),
    );
    expect(onSelectModel).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Clear model filter' }));
    expect(onSelectModel).toHaveBeenCalledWith(null);
  }, USAGE_TEST_TIMEOUT_MS);

  it('keeps the model scope clearable when the filter has no turns', async () => {
    const base = makeUsageResponse();
    installFetch({
      ...base,
      totals: { ...base.totals, turns: 0 },
      series: [],
      byModel: [],
      byCell: [],
      byRequest: [],
      byCellSegment: [],
    });
    renderUsage({}, vi.fn(), makeCellsFeed({ cells: CELLS }), { model: 'model-a' });
    await screen.findByText('No usage in this range');

    expect(screen.getByTestId('usage-scope')).toHaveTextContent(
      'Showing all cells · model model-a.',
    );
    expect(screen.getByRole('button', { name: 'Clear model filter' })).toBeInTheDocument();
  }, USAGE_TEST_TIMEOUT_MS);

  it('opens a request from a Top requests row without applying the cell scope', async () => {
    installFetch();
    const onSelectCell = vi.fn();
    const onSelectSegment = vi.fn();
    const onSelectRequest = vi.fn();
    renderUsage({}, vi.fn(), makeCellsFeed({ cells: CELLS }), {
      onSelectCell,
      onSelectSegment,
      onSelectRequest,
    });
    await screen.findByText('Effective cost');

    const button = screen.getByRole('button', { name: 'Open request A request' });
    expect(screen.queryByRole('button', { name: 'Open request Model A' })).not.toBeInTheDocument();
    fireEvent.click(button);

    expect(onSelectRequest).toHaveBeenCalledWith('req-1');
    expect(onSelectCell).not.toHaveBeenCalled();
    expect(onSelectSegment).not.toHaveBeenCalled();

    onSelectRequest.mockClear();
    fireEvent.click(button.closest('tr')!);
    expect(onSelectRequest).toHaveBeenCalledWith('req-1');
    expect(onSelectCell).not.toHaveBeenCalled();
    expect(onSelectSegment).not.toHaveBeenCalled();
  }, USAGE_TEST_TIMEOUT_MS);

  it('leaves a Top requests row with no request id inert', async () => {
    const base = makeUsageResponse();
    installFetch(
      makeUsageResponse({
        byRequest: [{ ...base.byRequest[0]!, key: '', label: 'Orphan request' }],
      }),
    );
    const onSelectRequest = vi.fn();
    renderUsage({}, vi.fn(), makeCellsFeed({ cells: CELLS }), { onSelectRequest });
    await screen.findByText('Effective cost');

    expect(screen.queryByRole('button', { name: /Open request/ })).not.toBeInTheDocument();
    fireEvent.click(screen.getByText('Orphan request'));
    expect(onSelectRequest).not.toHaveBeenCalled();
  }, USAGE_TEST_TIMEOUT_MS);

  it('opens an unassigned request from a Top requests row', async () => {
    const base = makeUsageResponse();
    installFetch(
      makeUsageResponse({
        byRequest: [
          {
            ...base.byRequest[0]!,
            cellId: '',
            cellLabel: 'Unassigned',
          },
        ],
      }),
    );
    const onSelectRequest = vi.fn();
    renderUsage({}, vi.fn(), makeCellsFeed({ cells: [] }), { onSelectRequest });
    await screen.findByText('Effective cost');

    fireEvent.click(screen.getByRole('button', { name: 'Open request A request' }));
    expect(onSelectRequest).toHaveBeenCalledWith('req-1');
  }, USAGE_TEST_TIMEOUT_MS);

  it('renders a stacked token timeline with per-kind tooltips', async () => {
    installFetch();
    renderUsage();

    expect(await screen.findByText('Tokens over time')).toBeInTheDocument();
    expect(screen.getByText('Cache read tokens')).toBeInTheDocument();
    expect(screen.getByText('Cache write tokens')).toBeInTheDocument();
    const bars = within(screen.getByTestId('tokens-chart')).getAllByRole('img');
    expect(bars).toHaveLength(2);
    const titles = bars.map((bar) => bar.getAttribute('aria-label') ?? '');
    expect(titles[0]).toContain('120 input');
    expect(titles[0]).toContain('40 output');
    expect(titles[0]).toContain('10 cache read');
    expect(titles[0]).toContain('5 cache write');
    expect(titles[0]).toContain('2 reasoning');
    expect(screen.getByTestId('tokens-chart')).toHaveTextContent('2 turns');
  });

  it('exposes the cost timeline bars to screen readers', async () => {
    installFetch();
    renderUsage();

    expect(await screen.findByText('Cost over time')).toBeInTheDocument();
    const bars = within(screen.getByTestId('cost-chart')).getAllByRole('img');
    expect(bars).toHaveLength(2);

    for (const bar of bars) {
      const label = bar.getAttribute('aria-label');
      expect(label).toBeTruthy();
      expect(label).toBe(bar.getAttribute('title'));
    }

    const labels = bars.map((bar) => bar.getAttribute('aria-label') ?? '');
    expect(labels[0]).toContain('$0.0100');
    expect(labels[0]).toContain('$0.0100 reported');
    expect(labels[0]).toContain('$0 estimated');
    expect(labels[0]).toContain('0 unpriced');
    expect(labels[0]).toContain('177 tokens');
    expect(labels[0]).toContain('1 turns');
    expect(labels[1]).toContain('$0.0040');
    expect(labels[1]).toContain('$0 reported');
    expect(labels[1]).toContain('$0.0040 estimated');
    expect(labels[1]).toContain('0 unpriced');
  });

  it('shows the token timeline empty state when the series has no turns', async () => {
    installFetch(makeUsageResponse({ series: [] }));
    renderUsage();

    expect(await screen.findByText('Tokens over time')).toBeInTheDocument();
    expect(screen.getByTestId('tokens-chart')).toHaveTextContent('No turns in this range.');
  });

  it('gives both timelines bar columns a definite height', async () => {
    installFetch();
    renderUsage();

    expect(await screen.findByText('Cost over time')).toBeInTheDocument();
    expect(await screen.findByText('Tokens over time')).toBeInTheDocument();

    for (const chart of ['cost-chart', 'tokens-chart']) {
      const bars = within(screen.getByTestId(chart)).getAllByTestId('usage-bar');
      expect(bars).toHaveLength(2);
      for (const bar of bars) {
        expect(bar).toHaveClass('h-full', 'flex-col', 'justify-end');
        const fill = bar.firstElementChild as HTMLElement | null;
        expect(fill).not.toBeNull();
        expect(Number.parseFloat(fill?.style.height ?? '')).toBeGreaterThan(0);
      }
    }
  });

  it('shows a retryable failure instead of pretending there are no budgets', async () => {
    installFetch();
    const { budgetFeed } = renderUsage({
      budgets: null,
      error: '503 Service Unavailable',
    });

    expect(await screen.findByText('Monthly budgets')).toBeInTheDocument();
    expect(screen.getByRole('alert')).toHaveTextContent("Couldn't load budgets.");
    expect(screen.getByRole('alert')).toHaveTextContent('503 Service Unavailable');
    expect(screen.queryByText(/No budgets configured/)).not.toBeInTheDocument();
    expect(screen.queryByText('$0.00')).not.toBeInTheDocument();
    expect(screen.getByText('Effective cost')).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    expect(budgetFeed.refresh).toHaveBeenCalledTimes(1);
  });

  it('keeps the last good budget status while a refresh is failing', async () => {
    installFetch();
    renderUsage({ error: 'offline' });

    expect(await screen.findByText('Monthly budgets')).toBeInTheDocument();
    expect(screen.getByRole('status')).toHaveTextContent(
      "Couldn't refresh budgets; showing the last successful update.",
    );
    expect(screen.getByText(/At least \$85\.00 of \$100\.00/)).toBeInTheDocument();
    expect(screen.getByText(/warning at 80%/)).toBeInTheDocument();
  });

  it('acknowledges an active alert from the budget card', async () => {
    installFetch();
    const { budgetFeed } = renderUsage({
      budgets: { ...BUDGETS, alerts: [ALERT] },
    });

    fireEvent.click(
      await screen.findByRole('button', {
        name: 'Dismiss budget alert for overall spend',
      }),
    );

    expect(budgetFeed.acknowledge).toHaveBeenCalledWith(ALERT);
  });
});
