import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { MasterDetail } from './MasterDetail';
import { jsonResponse, makeCellsFeed, makeProcessResponse } from './test/fixtures';
import type { CellDetail, MasterEvent } from './types';

// The drawer polls and loads several resources. Give its queries and whole-case
// budgets room under full-suite load while keeping them bounded.
const ASYNC_TIMEOUT_MS = 10_000;
const MASTER_DETAIL_TEST_TIMEOUT_MS = 30_000;

function makeCell(): CellDetail {
  const process = makeProcessResponse();
  return {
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
    process: { version: process.version, segments: process.segments },
    createdAt: 1,
  };
}

function makeReport(id: string, content: string, createdAt: number) {
  return {
    id,
    cellId: 'c1',
    windowStart: createdAt - 360 * 60_000,
    windowEnd: createdAt,
    windowMinutes: 360,
    content,
    stats: {},
    createdAt,
  };
}

function summaryRequests(urls: string[]): URLSearchParams[] {
  return urls
    .filter((url) => url.startsWith('/api/summaries?'))
    .map((url) => new URL(url, 'http://localhost').searchParams);
}

function stubMasterDetail(
  summaries: (params: URLSearchParams) => unknown,
  extra: { scorecardRun?: unknown; urls?: string[] } = {},
) {
  const urls = extra.urls ?? [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      urls.push(url);
      if (url === '/api/process') return jsonResponse(makeProcessResponse());
      if (url === '/api/master/status?cellId=c1') {
        return jsonResponse({
          enabled: true,
          intervalMinutes: 3,
          running: false,
          nextRunAt: null,
          lastRunAt: null,
          lastResult: null,
        });
      }
      if (url.startsWith('/api/master/events')) return jsonResponse([]);
      if (url.startsWith('/api/summaries?')) {
        const params = new URL(url, 'http://localhost').searchParams;
        return jsonResponse(summaries(params));
      }
      if (url === '/api/summaries/status?cellId=c1') {
        return jsonResponse({
          enabled: false,
          intervalMinutes: 360,
          windowMinutes: 360,
          running: false,
          nextRunAt: null,
          lastRunAt: null,
          lastError: null,
        });
      }
      if (url === '/api/summaries/run?cellId=c1') {
        return jsonResponse(extra.scorecardRun ?? null);
      }
      if (url === '/api/requests/__master__%3Ac1/clarify') {
        return jsonResponse({ started: true, active: false, transcript: [] });
      }
      return jsonResponse([]);
    }),
  );
  return urls;
}

function masterResponse(url: string, reportContent = 'Initial report'): Response {
  if (url === '/api/process') return jsonResponse(makeProcessResponse());
  if (url === '/api/master/status?cellId=c1') {
    return jsonResponse({
      enabled: true,
      intervalMinutes: 3,
      running: false,
      nextRunAt: null,
      lastRunAt: null,
      lastResult: null,
    });
  }
  if (url.startsWith('/api/master/events')) return jsonResponse([]);
  if (url.startsWith('/api/summaries?')) {
    return jsonResponse([makeReport('report', reportContent, Date.now())]);
  }
  if (url === '/api/summaries/status?cellId=c1') {
    return jsonResponse({
      enabled: false,
      intervalMinutes: 360,
      windowMinutes: 360,
      running: false,
      nextRunAt: null,
      lastRunAt: null,
      lastError: null,
    });
  }
  return jsonResponse([]);
}

interface DeferredMasterCall {
  url: string;
  signal: AbortSignal | null | undefined;
  resolve: (response: Response) => void;
}

function installDeferredMasterFetch(options: { abortable: boolean }): DeferredMasterCall[] {
  const calls: DeferredMasterCall[] = [];
  vi.stubGlobal(
    'fetch',
    vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url === '/api/requests/__master__%3Ac1/clarify') {
        return Promise.resolve(jsonResponse({ started: true, active: false, transcript: [] }));
      }
      return new Promise<Response>((resolve, reject) => {
        calls.push({ url, signal: init?.signal, resolve });
        if (!options.abortable) return;
        const signal = init?.signal;
        if (!signal) return;
        const abort = () => reject(new DOMException('Aborted', 'AbortError'));
        if (signal.aborted) abort();
        else signal.addEventListener('abort', abort, { once: true });
      });
    }),
  );
  return calls;
}

describe('MasterDetail', () => {
  it('shows the cell policy, activity, chat, and run control', async () => {
    const captured: { ran?: boolean; result?: Record<string, unknown> } = {};
    const process = makeProcessResponse();
    const urls: string[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        urls.push(url);
        if (url === '/api/process') return jsonResponse(process);
        if (url === '/api/master/status?cellId=c1') {
          return jsonResponse({
            enabled: true,
            intervalMinutes: 3,
            running: false,
            nextRunAt: Date.now() + 300_000,
            lastRunAt: Date.now() - 60_000,
            lastResult: captured.result ?? null,
          });
        }
          if (url.startsWith('/api/master/events')) {
          return jsonResponse([
            {
              id: 'e1',
              cellId: 'c1',
              requestId: 'r1',
              action: 'prod',
              detail: 'Build it',
              createdAt: Date.now() - 30_000,
            },
          ]);
        }
        if (url.startsWith('/api/summaries?')) return jsonResponse([]);
        if (url === '/api/summaries/status?cellId=c1') {
          return jsonResponse({
            enabled: false,
            intervalMinutes: 360,
            windowMinutes: 360,
            running: false,
            nextRunAt: null,
            lastRunAt: null,
            lastError: null,
          });
        }
        if (url === '/api/requests/__master__%3Ac1/clarify') {
          return jsonResponse({
            started: true,
            active: false,
            transcript: [{ role: 'agent', kind: 'text', text: 'cell note', ts: 1 }],
          });
        }
        if (url === '/api/master/run?cellId=c1') {
          captured.ran = true;
          captured.result = {
            ranAt: Date.now(),
            cells: 1,
            dispatch: 0,
            started: 0,
            prodded: 0,
            reviewed: 0,
            advanced: 0,
            followUps: 0,
            skipped: 0,
          };
          return jsonResponse(captured.result);
        }
        return jsonResponse([]);
      }),
    );

    render(
      <MasterDetail
        cellId="c1"
        commands={[]}
        cellsFeed={makeCellsFeed({ cells: [makeCell()] })}
        onClose={() => {}}
        onConfigure={() => {}}
        onError={() => {}}
      />,
    );

    expect(await screen.findByText('Alpha · process automation', undefined, { timeout: ASYNC_TIMEOUT_MS })).toBeInTheDocument();
    // The header renders before the drawer's parallel loads resolve.
    await waitFor(
      () => expect(screen.queryByText(/Loading master/)).not.toBeInTheDocument(),
      { timeout: ASYNC_TIMEOUT_MS },
    );
    expect(screen.getByText('Cron loop')).toBeInTheDocument();
    expect(screen.getByText('Activity')).toBeInTheDocument();
    expect(screen.getByText(/Master chat/)).toBeInTheDocument();
    expect(screen.getByRole('group', { name: 'Chat view' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Agent log' })).toBeInTheDocument();
    expect(await screen.findByText('cell note', undefined, { timeout: ASYNC_TIMEOUT_MS })).toBeInTheDocument();
    expect(screen.getByText('Build it')).toBeInTheDocument();
    expect(urls).toContain('/api/master/status?cellId=c1');
    expect(urls).toContain('/api/requests/__master__%3Ac1/clarify');
    expect(urls).not.toContain('/api/cells');
    expect(urls.some((url) => url === '/api/config')).toBe(false);

    const [initialSummary] = summaryRequests(urls);
    expect(initialSummary?.get('cellId')).toBe('c1');
    expect(initialSummary?.get('limit')).toBe('5');
    const since = Number(initialSummary?.get('since'));
    expect(Number.isFinite(since)).toBe(true);
    expect(Math.abs(since - (Date.now() - 72 * 60 * 60_000))).toBeLessThan(60_000);
    expect(urls.some((url) => url.startsWith('/api/summaries/latest'))).toBe(false);
    const period = screen.getByRole('group', { name: 'Scorecard period' });
    expect(within(period).getByRole('button', { name: '72h' })).toHaveAttribute(
      'aria-pressed',
      'true',
    );

    fireEvent.click(screen.getByRole('button', { name: 'Run now' }));
    await waitFor(() => expect(captured.ran).toBe(true), { timeout: ASYNC_TIMEOUT_MS });
    expect(await screen.findByText(/Last cycle: 0 started/, undefined, { timeout: ASYNC_TIMEOUT_MS })).toBeInTheDocument();
  }, MASTER_DETAIL_TEST_TIMEOUT_MS);

  it('caps recent activity and keeps every event scrollable', async () => {
    const events: MasterEvent[] = Array.from({ length: 30 }, (_, index) => ({
      id: `e${index}`,
      cellId: 'c1',
      requestId: null,
      action: 'cycle',
      detail: `Cycle ${index}`,
      createdAt: Date.now() - index * 1_000,
    }));
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url === '/api/process') return jsonResponse(makeProcessResponse());
        if (url === '/api/master/status?cellId=c1') {
          return jsonResponse({
            enabled: true,
            intervalMinutes: 3,
            running: false,
            nextRunAt: null,
            lastRunAt: null,
            lastResult: null,
          });
        }
        if (url.startsWith('/api/master/events')) return jsonResponse(events);
        if (url.startsWith('/api/summaries?')) return jsonResponse([]);
        if (url === '/api/summaries/status?cellId=c1') {
          return jsonResponse({
            enabled: false,
            intervalMinutes: 360,
            windowMinutes: 360,
            running: false,
            nextRunAt: null,
            lastRunAt: null,
            lastError: null,
          });
        }
        if (url === '/api/requests/__master__%3Ac1/clarify') {
          return jsonResponse({ started: true, active: false, transcript: [] });
        }
        return jsonResponse([]);
      }),
    );

    render(
      <MasterDetail
        cellId="c1"
        commands={[]}
        cellsFeed={makeCellsFeed({ cells: [makeCell()] })}
        onClose={() => {}}
        onConfigure={() => {}}
        onError={() => {}}
      />,
    );

    const list = await screen.findByRole('list', { name: 'Recent activity' }, { timeout: ASYNC_TIMEOUT_MS });
    expect(list).toHaveClass('max-h-80', 'overflow-y-auto');
    expect(within(list).getAllByRole('listitem')).toHaveLength(30);
  }, MASTER_DETAIL_TEST_TIMEOUT_MS);

  it('runs a scorecard and passes the selected cell to configure', async () => {
    const process = makeProcessResponse();
    const urls: string[] = [];
    const onConfigure = vi.fn();
    const scorecard = {
      id: 's1',
      cellId: 'c1',
      windowStart: Date.now() - 360 * 60_000,
      windowEnd: Date.now(),
      windowMinutes: 360,
      content: '# Quiet window\n\nNo activity.',
      stats: {
        windowStart: Date.now() - 360 * 60_000,
        windowEnd: Date.now(),
        windowMinutes: 360,
        cell: { id: 'c1', name: 'Alpha' },
        requests: {
          total: 0,
          byState: {},
          created: 0,
          updated: 0,
          completed: 0,
          dropped: 0,
          stalled: [],
          unchecked: 0,
          agentStatus: {},
        },
        activity: {},
        previous: { created: 0, completed: 0, dropped: 0, activity: {} },
      },
      createdAt: Date.now(),
    };
    const capturedScorecard: { ran?: boolean } = {};
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        urls.push(url);
        if (url === '/api/process') return jsonResponse(process);
        if (url === '/api/master/status?cellId=c1') {
          return jsonResponse({
            enabled: true,
            intervalMinutes: 3,
            running: false,
            nextRunAt: null,
            lastRunAt: null,
            lastResult: null,
          });
        }
          if (url.startsWith('/api/master/events')) return jsonResponse([]);
        if (url.startsWith('/api/summaries?')) return jsonResponse([scorecard]);
        if (url === '/api/summaries/status?cellId=c1') {
          return jsonResponse({
            enabled: true,
            intervalMinutes: 360,
            windowMinutes: 360,
            running: false,
            nextRunAt: Date.now() + 300_000,
            lastRunAt: Date.now() - 60_000,
            lastError: null,
          });
        }
        if (url === '/api/summaries/run?cellId=c1') {
          capturedScorecard.ran = true;
          return jsonResponse(scorecard);
        }
        if (url === '/api/requests/__master__%3Ac1/clarify') {
          return jsonResponse({
            started: true,
            active: false,
            transcript: [{ role: 'agent', kind: 'text', text: 'cell note', ts: 1 }],
          });
        }
        return jsonResponse([]);
      }),
    );

    render(
      <MasterDetail
        cellId="c1"
        commands={[]}
        cellsFeed={makeCellsFeed({ cells: [makeCell()] })}
        onClose={() => {}}
        onConfigure={onConfigure}
        onError={() => {}}
      />,
    );

    expect(await screen.findByText('Alpha · process automation', undefined, { timeout: ASYNC_TIMEOUT_MS })).toBeInTheDocument();
    expect(await screen.findByText('cell note', undefined, { timeout: ASYNC_TIMEOUT_MS })).toBeInTheDocument();
    expect(await screen.findByText('No activity.', undefined, { timeout: ASYNC_TIMEOUT_MS })).toBeInTheDocument();
    expect(urls).toContain('/api/master/status?cellId=c1');
    expect(urls).toContain('/api/requests/__master__%3Ac1/clarify');
    expect(urls).toContain('/api/summaries/status?cellId=c1');

    fireEvent.click(screen.getByRole('button', { name: 'Run scorecard now' }));
    await waitFor(() => expect(capturedScorecard.ran).toBe(true), { timeout: ASYNC_TIMEOUT_MS });

    fireEvent.click(screen.getByRole('button', { name: 'Configure' }));
    expect(onConfigure).toHaveBeenCalledWith(expect.objectContaining({ id: 'c1' }));
  }, MASTER_DETAIL_TEST_TIMEOUT_MS);

  it('reloads the scorecard history for the selected period and all time', async () => {
    const now = Date.now();
    const reports = [
      makeReport('s2', 'Newest scorecard', now),
      makeReport('s1', 'Older scorecard', now - 60 * 60_000),
    ];
    const urls = stubMasterDetail((params) => {
      const since = params.get('since');
      return since ? reports.filter((report) => report.createdAt >= Number(since)) : reports;
    });

    render(
      <MasterDetail
        cellId="c1"
        commands={[]}
        cellsFeed={makeCellsFeed({ cells: [makeCell()] })}
        onClose={() => {}}
        onConfigure={() => {}}
        onError={() => {}}
      />,
    );

    expect(await screen.findByText('Newest scorecard', undefined, { timeout: ASYNC_TIMEOUT_MS })).toBeInTheDocument();
    expect(screen.getByText('Earlier scorecards (1)')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Load older' })).not.toBeInTheDocument();

    const initial = summaryRequests(urls)[0];
    expect(initial?.get('limit')).toBe('5');
    expect(Math.abs(Number(initial?.get('since')) - (Date.now() - 72 * 60 * 60_000))).toBeLessThan(60_000);

    fireEvent.click(screen.getByRole('button', { name: '7d' }));
    await waitFor(
      () =>
        expect(
          summaryRequests(urls).some((params) => {
            const since = Number(params.get('since'));
            return (
              Number.isFinite(since) &&
              Math.abs(since - (Date.now() - 7 * 24 * 60 * 60_000)) < 60_000
            );
          }),
        ).toBe(true),
      { timeout: ASYNC_TIMEOUT_MS },
    );

    fireEvent.click(screen.getByRole('button', { name: 'All' }));
    await waitFor(
      () => expect(summaryRequests(urls).some((params) => !params.has('since'))).toBe(true),
      { timeout: ASYNC_TIMEOUT_MS },
    );
    expect(summaryRequests(urls).find((params) => !params.has('since'))?.get('limit')).toBe('5');
  }, MASTER_DETAIL_TEST_TIMEOUT_MS);

  it('keeps a report generated outside the period out of the card', async () => {
    const old = makeReport('old', 'Old scorecard', Date.now() - 10 * 24 * 60 * 60_000);
    stubMasterDetail((params) => (params.has('since') ? [] : [old]));

    render(
      <MasterDetail
        cellId="c1"
        commands={[]}
        cellsFeed={makeCellsFeed({ cells: [makeCell()] })}
        onClose={() => {}}
        onConfigure={() => {}}
        onError={() => {}}
      />,
    );

    expect(
      await screen.findByText(/No scorecards in the last 72 hours/, undefined, {
        timeout: ASYNC_TIMEOUT_MS,
      }),
    ).toBeInTheDocument();
    expect(screen.queryByText('Old scorecard')).not.toBeInTheDocument();
    expect(screen.getByRole('group', { name: 'Scorecard period' })).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'All' }));
    expect(await screen.findByText('Old scorecard', undefined, { timeout: ASYNC_TIMEOUT_MS })).toBeInTheDocument();
  }, MASTER_DETAIL_TEST_TIMEOUT_MS);

  it('shows the all-time empty state when no scorecard exists', async () => {
    stubMasterDetail(() => []);

    render(
      <MasterDetail
        cellId="c1"
        commands={[]}
        cellsFeed={makeCellsFeed({ cells: [makeCell()] })}
        onClose={() => {}}
        onConfigure={() => {}}
        onError={() => {}}
      />,
    );

    expect(
      await screen.findByText(/No scorecards in the last 72 hours/, undefined, {
        timeout: ASYNC_TIMEOUT_MS,
      }),
    ).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'All' }));
    expect(
      await screen.findByText(/No scorecard yet/, undefined, { timeout: ASYNC_TIMEOUT_MS }),
    ).toBeInTheDocument();
  }, MASTER_DETAIL_TEST_TIMEOUT_MS);

  it('applies a custom local window and still caps the card at five reports', async () => {
    const now = new Date(2026, 10, 15, 10, 30, 0, 0).getTime();
    const nowSpy = vi.spyOn(Date, 'now').mockReturnValue(now);
    try {
      const reports = [
        makeReport('s6', 'Newest report', now),
        makeReport('s5', 'Second report', now - 60 * 60_000),
        makeReport('s4', 'Third report', now - 2 * 60 * 60_000),
        makeReport('s3', 'Fourth report', now - 3 * 60 * 60_000),
        makeReport('s2', 'Fifth report', now - 4 * 60 * 60_000),
        makeReport('s1', 'Sixth report', now - 5 * 60 * 60_000),
      ];
      const urls = stubMasterDetail((params) => {
        const since = params.has('since') ? Number(params.get('since')) : -Infinity;
        const until = params.has('until') ? Number(params.get('until')) : Infinity;
        const limit = Number(params.get('limit') ?? reports.length);
        return reports
          .filter((report) => report.createdAt >= since && report.createdAt <= until)
          .slice(0, limit);
      });

      render(
        <MasterDetail
          cellId="c1"
          commands={[]}
          cellsFeed={makeCellsFeed({ cells: [makeCell()] })}
          onClose={() => {}}
          onConfigure={() => {}}
          onError={() => {}}
        />,
      );

      expect(
        await screen.findByText('Newest report', undefined, { timeout: ASYNC_TIMEOUT_MS }),
      ).toBeInTheDocument();
      expect(screen.getByText('Earlier scorecards (4)')).toBeInTheDocument();
      expect(screen.queryByText('Sixth report')).not.toBeInTheDocument();
      expect(screen.queryByRole('button', { name: 'Load older' })).not.toBeInTheDocument();

      const period = screen.getByRole('group', { name: 'Scorecard period' });
      expect(within(period).getByRole('button', { name: '72h' })).toHaveAttribute(
        'aria-pressed',
        'true',
      );
      expect(within(period).getByRole('button', { name: 'Custom' })).toBeInTheDocument();

      const initial = summaryRequests(urls)[0];
      expect(initial?.get('limit')).toBe('5');
      expect(initial?.get('since')).toBe(String(now - 72 * 60 * 60_000));
      expect(initial?.has('until')).toBe(false);

      fireEvent.click(within(period).getByRole('button', { name: 'Custom' }));
      await waitFor(() => expect(summaryRequests(urls)).toHaveLength(2), {
        timeout: ASYNC_TIMEOUT_MS,
      });

      const prefilled = summaryRequests(urls)[1];
      expect(prefilled?.get('limit')).toBe('5');
      expect(prefilled?.get('since')).toBe(
        String(new Date(2026, 10, 12, 0, 0, 0, 0).getTime()),
      );
      expect(prefilled?.get('until')).toBe(
        String(new Date(2026, 10, 15, 23, 59, 59, 999).getTime()),
      );
      expect(
        within(screen.getByRole('group', { name: 'Scorecard period' })).getByRole('button', {
          name: 'Custom',
        }),
      ).toHaveAttribute('aria-pressed', 'true');
      expect(screen.getByLabelText('Start time')).toHaveValue('00:00');
      expect(screen.getByLabelText('End time')).toHaveValue('23:59');
      expect(screen.getByText(/^Applied: /)).toBeInTheDocument();

      const beforeEdits = summaryRequests(urls).length;
      fireEvent.change(screen.getByLabelText('Start date'), {
        target: { value: '2026-11-13' },
      });
      fireEvent.change(screen.getByLabelText('Start time'), {
        target: { value: '08:00' },
      });
      fireEvent.change(screen.getByLabelText('End date'), {
        target: { value: '2026-11-14' },
      });
      fireEvent.change(screen.getByLabelText('End time'), {
        target: { value: '12:00' },
      });
      expect(summaryRequests(urls)).toHaveLength(beforeEdits);

      fireEvent.click(screen.getByRole('button', { name: 'Apply' }));
      await waitFor(() => expect(summaryRequests(urls)).toHaveLength(beforeEdits + 1), {
        timeout: ASYNC_TIMEOUT_MS,
      });
      const applied = summaryRequests(urls).at(-1);
      expect(applied?.get('limit')).toBe('5');
      expect(applied?.get('since')).toBe(
        String(new Date(2026, 10, 13, 8, 0, 0, 0).getTime()),
      );
      expect(applied?.get('until')).toBe(
        String(new Date(2026, 10, 14, 12, 0, 59, 999).getTime()),
      );
    } finally {
      nowSpy.mockRestore();
    }
  }, MASTER_DETAIL_TEST_TIMEOUT_MS);

  it('rejects an invalid custom window without sending a request', async () => {
    const now = new Date(2026, 10, 15, 10, 30, 0, 0).getTime();
    const nowSpy = vi.spyOn(Date, 'now').mockReturnValue(now);
    try {
      const urls = stubMasterDetail(() => [makeReport('s1', 'Newest report', now)]);

      render(
        <MasterDetail
          cellId="c1"
          commands={[]}
          cellsFeed={makeCellsFeed({ cells: [makeCell()] })}
          onClose={() => {}}
          onConfigure={() => {}}
          onError={() => {}}
        />,
      );

      expect(
        await screen.findByText('Newest report', undefined, { timeout: ASYNC_TIMEOUT_MS }),
      ).toBeInTheDocument();
      fireEvent.click(screen.getByRole('button', { name: 'Custom' }));
      await waitFor(() => expect(summaryRequests(urls)).toHaveLength(2), {
        timeout: ASYNC_TIMEOUT_MS,
      });

      fireEvent.change(screen.getByLabelText('Start date'), {
        target: { value: '2030-05-10' },
      });
      fireEvent.change(screen.getByLabelText('Start time'), {
        target: { value: '12:00' },
      });
      fireEvent.change(screen.getByLabelText('End date'), {
        target: { value: '2030-05-10' },
      });
      fireEvent.change(screen.getByLabelText('End time'), {
        target: { value: '08:00' },
      });

      expect(screen.getByText('Choose a start on or before the end.')).toBeInTheDocument();
      const apply = screen.getByRole('button', { name: 'Apply' });
      expect(apply).toBeDisabled();
      const before = summaryRequests(urls).length;
      fireEvent.click(apply);
      expect(summaryRequests(urls)).toHaveLength(before);
      expect(screen.getByText('Newest report')).toBeInTheDocument();

      fireEvent.change(screen.getByLabelText('Start date'), { target: { value: '' } });
      expect(screen.getByText('Choose both a start and end date.')).toBeInTheDocument();
      expect(screen.getByRole('button', { name: 'Apply' })).toBeDisabled();
      fireEvent.click(screen.getByRole('button', { name: 'Apply' }));
      expect(summaryRequests(urls)).toHaveLength(before);
    } finally {
      nowSpy.mockRestore();
    }
  }, MASTER_DETAIL_TEST_TIMEOUT_MS);

  it('resets Custom to a rolling preset and prefills it again', async () => {
    const now = new Date(2026, 10, 15, 10, 30, 0, 0).getTime();
    const nowSpy = vi.spyOn(Date, 'now').mockReturnValue(now);
    try {
      const urls = stubMasterDetail(() => [makeReport('s1', 'Newest report', now)]);

      render(
        <MasterDetail
          cellId="c1"
          commands={[]}
          cellsFeed={makeCellsFeed({ cells: [makeCell()] })}
          onClose={() => {}}
          onConfigure={() => {}}
          onError={() => {}}
        />,
      );

      expect(
        await screen.findByText('Newest report', undefined, { timeout: ASYNC_TIMEOUT_MS }),
      ).toBeInTheDocument();
      fireEvent.click(screen.getByRole('button', { name: 'Custom' }));
      await waitFor(() => expect(summaryRequests(urls)).toHaveLength(2), {
        timeout: ASYNC_TIMEOUT_MS,
      });

      fireEvent.click(screen.getByRole('button', { name: '7d' }));
      await waitFor(() => expect(summaryRequests(urls)).toHaveLength(3), {
        timeout: ASYNC_TIMEOUT_MS,
      });
      const preset = summaryRequests(urls)[2];
      expect(preset?.has('until')).toBe(false);
      expect(preset?.get('since')).toBe(String(now - 7 * 24 * 60 * 60_000));
      expect(screen.queryByLabelText('Start date')).not.toBeInTheDocument();
      const period = screen.getByRole('group', { name: 'Scorecard period' });
      expect(within(period).getByRole('button', { name: '7d' })).toHaveAttribute(
        'aria-pressed',
        'true',
      );
      expect(within(period).getByRole('button', { name: 'Custom' })).toHaveAttribute(
        'aria-pressed',
        'false',
      );

      fireEvent.click(within(period).getByRole('button', { name: 'Custom' }));
      await waitFor(() => expect(summaryRequests(urls)).toHaveLength(4), {
        timeout: ASYNC_TIMEOUT_MS,
      });
      const reseeded = summaryRequests(urls)[3];
      expect(reseeded?.get('since')).toBe(
        String(new Date(2026, 10, 8, 0, 0, 0, 0).getTime()),
      );
      expect(reseeded?.get('until')).toBe(
        String(new Date(2026, 10, 15, 23, 59, 59, 999).getTime()),
      );
      expect(screen.getByLabelText('Start time')).toHaveValue('00:00');
      expect(screen.getByLabelText('End time')).toHaveValue('23:59');
    } finally {
      nowSpy.mockRestore();
    }
  }, MASTER_DETAIL_TEST_TIMEOUT_MS);

  it('shows the custom empty state for a window with no reports', async () => {
    stubMasterDetail(() => []);

    render(
      <MasterDetail
        cellId="c1"
        commands={[]}
        cellsFeed={makeCellsFeed({ cells: [makeCell()] })}
        onClose={() => {}}
        onConfigure={() => {}}
        onError={() => {}}
      />,
    );

    expect(
      await screen.findByText(/No scorecards in the last 72 hours/, undefined, {
        timeout: ASYNC_TIMEOUT_MS,
      }),
    ).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Custom' }));
    expect(
      await screen.findByText(/No scorecards in the selected range/, undefined, {
        timeout: ASYNC_TIMEOUT_MS,
      }),
    ).toBeInTheDocument();
    expect(screen.queryByText(/No scorecards in the last 72 hours/)).not.toBeInTheDocument();
  }, MASTER_DETAIL_TEST_TIMEOUT_MS);

  it('replaces an open drawer with a deleted state and no actions', async () => {
    const onClose = vi.fn();
    const fetchMock = vi.fn(async () => jsonResponse([]));
    vi.stubGlobal('fetch', fetchMock);

    render(
      <MasterDetail
        cellId="gone"
        commands={[]}
        cellsFeed={makeCellsFeed({ cells: [makeCell()] })}
        onClose={onClose}
        onConfigure={() => {}}
        onError={() => {}}
      />,
    );

    expect(await screen.findByText('This cell was deleted.')).toBeInTheDocument();
    expect(screen.getByTestId('master-title')).toHaveTextContent('Cell deleted');
    expect(fetchMock).not.toHaveBeenCalled();
    expect(screen.queryByRole('button', { name: 'Configure' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Run now' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Run scorecard now' })).not.toBeInTheDocument();
    expect(screen.queryByTestId('master-chat')).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Close master detail' }));
    expect(onClose).toHaveBeenCalled();
  });

  it('aborts a superseded master batch and keeps the newest period in control', async () => {
    const calls = installDeferredMasterFetch({ abortable: true });
    const onError = vi.fn();
    render(
      <MasterDetail
        cellId="c1"
        commands={[]}
        cellsFeed={makeCellsFeed({ cells: [makeCell()] })}
        onClose={() => {}}
        onConfigure={() => {}}
        onError={onError}
      />,
    );
    await waitFor(() => expect(calls).toHaveLength(5), { timeout: ASYNC_TIMEOUT_MS });
    const initialSignals = calls.slice(0, 5).map((call) => call.signal);
    expect(new Set(initialSignals).size).toBe(1);
    expect(initialSignals[0]?.aborted).toBe(false);
    await act(async () => {
      for (const call of calls.slice(0, 5)) call.resolve(masterResponse(call.url));
      await Promise.resolve();
    });
    expect(
      await screen.findByText('Initial report', undefined, { timeout: ASYNC_TIMEOUT_MS }),
    ).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: '7d' }));
    await waitFor(() => expect(calls).toHaveLength(10), { timeout: ASYNC_TIMEOUT_MS });
    const middleSignals = calls.slice(5, 10).map((call) => call.signal);
    expect(new Set(middleSignals).size).toBe(1);
    expect(middleSignals[0]?.aborted).toBe(false);

    fireEvent.click(screen.getByRole('button', { name: '30d' }));
    await waitFor(() => expect(calls).toHaveLength(15), { timeout: ASYNC_TIMEOUT_MS });
    expect(middleSignals.every((signal) => signal?.aborted)).toBe(true);
    const newestSignals = calls.slice(10, 15).map((call) => call.signal);
    expect(new Set(newestSignals).size).toBe(1);
    expect(newestSignals[0]?.aborted).toBe(false);
    await act(async () => {
      await Promise.resolve();
    });
    expect(onError).not.toHaveBeenCalled();

    await act(async () => {
      for (const call of calls.slice(10, 15)) {
        call.resolve(masterResponse(call.url, 'Newest report'));
      }
      await Promise.resolve();
    });
    expect(
      await screen.findByText('Newest report', undefined, { timeout: ASYNC_TIMEOUT_MS }),
    ).toBeInTheDocument();
    expect(screen.queryByText('Initial report')).not.toBeInTheDocument();
    expect(onError).not.toHaveBeenCalled();
  }, MASTER_DETAIL_TEST_TIMEOUT_MS);

  it('aborts the active master batch on unmount and ignores a late response', async () => {
    const calls = installDeferredMasterFetch({ abortable: false });
    const onError = vi.fn();
    const { unmount } = render(
      <MasterDetail
        cellId="c1"
        commands={[]}
        cellsFeed={makeCellsFeed({ cells: [makeCell()] })}
        onClose={() => {}}
        onConfigure={() => {}}
        onError={onError}
      />,
    );
    await waitFor(() => expect(calls).toHaveLength(5), { timeout: ASYNC_TIMEOUT_MS });
    const signals = calls.map((call) => call.signal);
    expect(new Set(signals).size).toBe(1);

    unmount();
    expect(signals.every((signal) => signal?.aborted)).toBe(true);
    await act(async () => {
      for (const call of calls) call.resolve(masterResponse(call.url));
      await Promise.resolve();
    });
    expect(onError).not.toHaveBeenCalled();
  }, MASTER_DETAIL_TEST_TIMEOUT_MS);
});
