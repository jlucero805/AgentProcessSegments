import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { CellModal } from './CellModal';
import { jsonResponse, makeProcessResponse } from './test/fixtures';
import { waitForUi } from './test/waitFor';
import type { CellDetail } from './types';

// The modal debounces its draft sync by 300 ms and its own save can reject or
// time out after 5 s. Testing Library's 1 s query default and Vitest's 5 s case
// default leave too little slack when the host runs several suites or a build in
// parallel, so give these cases and their queries room while keeping them bounded.
const ASYNC_TIMEOUT_MS = 10_000;
const CELL_MODAL_TEST_TIMEOUT_MS = 30_000;

describe('CellModal', () => {
  const baseProcess = () => {
    const process = makeProcessResponse();
    return { version: process.version, segments: process.segments };
  };

  it('creates a cell with a full process policy', async () => {
    let created:
      | {
          name?: string;
          process?: { segments?: unknown[] };
          masterIntervalMinutes?: number | null;
          maxConcurrent?: number;
          harness?: string | null;
          model?: string | null;
          effort?: string | null;
          monthlyBudgetUsd?: number | null;
          pauseOnExceeded?: boolean;
          pauseOnUnknownCost?: boolean;
          autocompactPercent?: number;
          turnTimeoutMs?: number | null;
        }
      | undefined;
    let draft: Record<string, unknown> | undefined;
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        if (url === '/api/process') return jsonResponse(makeProcessResponse());
        if (url === '/api/models') {
          return jsonResponse({
            models: [
              {
                id: 'opencode-go/deepseek-v4.1-flash',
                label: 'DeepSeek V4.1 Flash',
              },
              { id: 'm1', label: 'Model One' },
            ],
            source: 'probe',
            effortLevels: ['low', 'medium', 'high'],
            supportsEffort: true,
            defaultModel: 'opencode-go/deepseek-v4.1-flash',
          });
        }
        if (url.startsWith('/api/cell-drafts/') && init?.method === 'PUT') {
          draft = JSON.parse(String(init.body)) as Record<string, unknown>;
          return jsonResponse({ id: 'draft-1', name: 'Draft' });
        }
        if (url === '/api/cells' && init?.method === 'POST') {
          created = JSON.parse(String(init.body)) as typeof created;
          const cell: CellDetail = {
            id: 'c2',
            name: created?.name ?? 'Cell',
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
            process: baseProcess(),
            createdAt: 2,
          };
          return jsonResponse(cell, 201);
        }
        return jsonResponse([]);
      }),
    );
    const onSaved = vi.fn();

    render(
      <CellModal open cell={null} commands={[]} onClose={() => {}} onSaved={onSaved} onError={() => {}} />,
    );

    expect(
      await screen.findByText('Cell process segments', undefined, {
        timeout: ASYNC_TIMEOUT_MS,
      }),
    ).toBeInTheDocument();
    expect(screen.getByText('Setup assistant')).toBeInTheDocument();
    expect(
      await screen.findByText('Model One', undefined, { timeout: ASYNC_TIMEOUT_MS }),
    ).toBeInTheDocument();
    const modelSelect = screen.getByRole('combobox', { name: /default model/i });
    await waitFor(
      () => expect(modelSelect).toHaveValue('opencode-go/deepseek-v4.1-flash'),
      { timeout: ASYNC_TIMEOUT_MS },
    );
    expect(screen.getByRole('spinbutton', { name: /auto-compact/i })).toHaveValue(80);
    fireEvent.change(screen.getByPlaceholderText('e.g. Work repo'), {
      target: { value: 'Work repo' },
    });
    fireEvent.change(screen.getByPlaceholderText('global default'), {
      target: { value: '3' },
    });
    fireEvent.change(screen.getByRole('combobox', { name: /default model/i }), {
      target: { value: 'm1' },
    });
    fireEvent.change(screen.getByRole('combobox', { name: /default difficulty/i }), {
      target: { value: 'high' },
    });
    fireEvent.change(screen.getByRole('spinbutton', { name: /monthly spend budget/i }), {
      target: { value: '42.5' },
    });
    const strict = screen.getByRole('checkbox', {
      name: /also pause this cell when a turn's cost is unknown/i,
    });
    expect(strict).toBeDisabled();
    fireEvent.click(
      screen.getByRole('checkbox', {
        name: /pause this cell's new work when its budget is exceeded/i,
      }),
    );
    expect(strict).not.toBeDisabled();
    fireEvent.click(strict);
    fireEvent.change(screen.getByRole('spinbutton', { name: /auto-compact/i }), {
      target: { value: '70' },
    });
    expect(screen.getByRole('spinbutton', { name: /turn timeout/i })).toHaveValue(null);
    fireEvent.change(screen.getByRole('spinbutton', { name: /turn timeout/i }), {
      target: { value: '900' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Create cell' }));

    await waitFor(() => expect(onSaved).toHaveBeenCalled(), {
      timeout: ASYNC_TIMEOUT_MS,
    });
    expect(created?.name).toBe('Work repo');
    expect(created?.masterIntervalMinutes).toBe(3);
    expect(created?.maxConcurrent).toBe(3);
    expect(created?.model).toBe('m1');
    expect(created?.effort).toBe('high');
    expect(created?.harness).toBeNull();
    expect(created?.monthlyBudgetUsd).toBe(42.5);
    expect(created?.pauseOnExceeded).toBe(true);
    expect(created?.pauseOnUnknownCost).toBe(true);
    expect(created?.autocompactPercent).toBe(70);
    expect(created?.turnTimeoutMs).toBe(900_000);
    expect(created?.process?.segments).toHaveLength(6);
    if (draft) expect(draft).not.toHaveProperty('monthlyBudgetUsd');
  }, CELL_MODAL_TEST_TIMEOUT_MS);

  it('switches the model catalog and effort control with the harness', async () => {
    const modelUrls: string[] = [];
    let created: { harness?: string | null; model?: string | null } | undefined;
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        if (url === '/api/process') return jsonResponse(makeProcessResponse());
        if (url.startsWith('/api/models')) {
          modelUrls.push(url);
          if (url.includes('harness=opencode')) {
            return jsonResponse({
              models: [{ id: 'open-model', label: 'Open model' }],
              source: 'fallback',
              effortLevels: ['low', 'medium', 'high'],
              harness: 'opencode',
              supportsEffort: false,
              defaultModel: 'open-model',
            });
          }
          return jsonResponse({
            models: [{ id: 'claude-model', label: 'Claude model' }],
            source: 'fallback',
            effortLevels: ['low', 'medium', 'high'],
            harness: 'claude',
            supportsEffort: true,
            defaultModel: null,
          });
        }
        if (url === '/api/cells' && init?.method === 'POST') {
          created = JSON.parse(String(init.body)) as typeof created;
          return jsonResponse(
            {
              id: 'c3',
              name: 'Open cell',
              masterEnabled: true,
              masterIntervalMinutes: null,
              maxConcurrent: 3,
              harness: 'opencode',
              model: null,
              effort: null,
              process: baseProcess(),
              createdAt: 3,
            },
            201,
          );
        }
        return jsonResponse([]);
      }),
    );

    render(
      <CellModal open cell={null} commands={[]} onClose={() => {}} onSaved={() => {}} onError={() => {}} />,
    );
    expect(await screen.findByText('Claude model', undefined, { timeout: ASYNC_TIMEOUT_MS })).toBeInTheDocument();

    fireEvent.change(screen.getByRole('combobox', { name: /agent harness/i }), {
      target: { value: 'opencode' },
    });
    expect(await screen.findByText('Open model', undefined, { timeout: ASYNC_TIMEOUT_MS })).toBeInTheDocument();
    expect(modelUrls).toContain('/api/models?harness=opencode');
    expect(screen.queryByRole('combobox', { name: /default difficulty/i })).not.toBeInTheDocument();
    expect(screen.getByRole('textbox', { name: /default difficulty/i })).toBeDisabled();

    fireEvent.change(screen.getByPlaceholderText('e.g. Work repo'), {
      target: { value: 'Open cell' },
    });
    const create = await waitForUi(
      () => {
        const button = screen.getByRole('button', { name: 'Create cell' });
        expect(button).toBeEnabled();
        return button;
      },
      { timeout: ASYNC_TIMEOUT_MS },
    );
    fireEvent.click(create);
    await waitFor(() => expect(created).toBeDefined(), { timeout: ASYNC_TIMEOUT_MS });
    expect(created?.harness).toBe('opencode');
  }, CELL_MODAL_TEST_TIMEOUT_MS);

  it('rejects an out-of-range auto-compaction percentage', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        if (url === '/api/process') return jsonResponse(makeProcessResponse());
        if (url === '/api/models') {
          return jsonResponse({ models: [], source: 'fallback', effortLevels: ['low'] });
        }
        if (url.startsWith('/api/cell-drafts/') && init?.method === 'PUT') {
          return jsonResponse({ id: 'draft-1', name: 'Draft' });
        }
        return jsonResponse([]);
      }),
    );
    const onError = vi.fn();
    const onSaved = vi.fn();

    render(
      <CellModal
        open
        cell={null}
        commands={[]}
        onClose={() => {}}
        onSaved={onSaved}
        onError={onError}
      />,
    );

    await screen.findByText('Cell process segments', undefined, { timeout: ASYNC_TIMEOUT_MS });
    fireEvent.change(screen.getByPlaceholderText('e.g. Work repo'), {
      target: { value: 'Bad threshold' },
    });
    fireEvent.change(screen.getByRole('spinbutton', { name: /auto-compact/i }), {
      target: { value: '100' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Create cell' }));

    await waitFor(() =>
      expect(onError).toHaveBeenCalledWith(
        'Auto-compact must be a whole number from 1 to 99.',
      ), { timeout: ASYNC_TIMEOUT_MS },
    );
    expect(onSaved).not.toHaveBeenCalled();
  }, CELL_MODAL_TEST_TIMEOUT_MS);

  it('shows an inline error and Retry when the setup draft cannot sync', async () => {
    let draftAttempts = 0;
    // The first PUT is debounced; wait for it explicitly so the budget below is
    // not silently consumed by the debounce timer on a loaded host.
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        if (url === '/api/process') return jsonResponse(makeProcessResponse());
        if (url === '/api/models') {
          return jsonResponse({
            models: [],
            source: 'fallback',
            effortLevels: ['low', 'medium', 'high'],
            supportsEffort: true,
          });
        }
        if (url.startsWith('/api/cell-drafts/') && init?.method === 'PUT') {
          draftAttempts += 1;
          if (draftAttempts === 1) {
            return jsonResponse({ error: 'invalid', message: 'draft rejected' }, 400);
          }
          return jsonResponse({ id: 'draft-1', name: 'Draft' });
        }
        if (url.endsWith('/clarify')) {
          return jsonResponse({ started: true, active: false, transcript: [] });
        }
        return jsonResponse([]);
      }),
    );
    const onError = vi.fn();

    render(
      <CellModal
        open
        cell={null}
        commands={[]}
        onClose={() => {}}
        onSaved={() => {}}
        onError={onError}
      />,
    );

    await waitFor(() => expect(draftAttempts).toBe(1), { timeout: ASYNC_TIMEOUT_MS });
    expect(
      await screen.findByText('Could not start the setup chat.', undefined, {
        timeout: ASYNC_TIMEOUT_MS,
      }),
    ).toBeInTheDocument();
    expect(screen.queryByText('Starting setup chat…')).not.toBeInTheDocument();
    expect(screen.getByText(/draft rejected/)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Retry' })).toBeInTheDocument();
    expect(onError).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    expect(
      await screen.findByPlaceholderText('Ask how this cell should be configured…', undefined, {
        timeout: ASYNC_TIMEOUT_MS,
      }),
    ).toBeInTheDocument();
    expect(draftAttempts).toBe(2);
  }, CELL_MODAL_TEST_TIMEOUT_MS);

  it('loads the current policy when editing an existing cell', async () => {
    const stale = baseProcess();
    stale.segments = stale.segments.map((segment) =>
      segment.id === 'plan' ? { ...segment, purpose: 'Stale plan purpose' } : segment,
    );
    const fresh = baseProcess();
    fresh.segments = fresh.segments.map((segment) =>
      segment.id === 'plan' ? { ...segment, purpose: 'Fresh plan purpose' } : segment,
    );
    const cell: CellDetail = {
      id: 'c1',
      name: 'Alpha',
      masterEnabled: true,
      masterIntervalMinutes: 7,
      maxConcurrent: 3,
      harness: null,
      model: null,
      effort: null,
      monthlyBudgetUsd: null,
    pauseOnExceeded: false,
    pauseOnUnknownCost: false,
      autocompactPercent: 80,
      turnTimeoutMs: 900_000,
      process: stale,
      createdAt: 1,
    };
    const serverCell: CellDetail = { ...cell, process: fresh };
    let patched: Record<string, unknown> | null = null;
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (init?.method === 'PATCH') {
        patched = JSON.parse(String(init.body)) as Record<string, unknown>;
        return jsonResponse({ ...serverCell, name: 'Renamed' });
      }
      if (url === '/api/cells/c1') return jsonResponse(serverCell);
      return jsonResponse([]);
    });
    vi.stubGlobal('fetch', fetchMock);
    const onSaved = vi.fn();

    render(
      <CellModal open cell={cell} commands={[]} onClose={() => {}} onSaved={onSaved} onError={() => {}} />,
    );

    const name = await screen.findByDisplayValue('Alpha', undefined, { timeout: ASYNC_TIMEOUT_MS });
    expect((await screen.findAllByText('Fresh plan purpose', undefined, { timeout: ASYNC_TIMEOUT_MS })).length).toBeGreaterThan(0);
    expect(screen.queryAllByText('Stale plan purpose')).toHaveLength(0);
    expect(fetchMock.mock.calls.some(([url]) => String(url) === '/api/cells/c1')).toBe(true);

    fireEvent.change(name, { target: { value: 'Renamed' } });
    expect(screen.getByRole('spinbutton', { name: /turn timeout/i })).toHaveValue(900);
    fireEvent.change(screen.getByRole('spinbutton', { name: /turn timeout/i }), {
      target: { value: '1800' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Save cell' }));

    await waitFor(() => expect(onSaved).toHaveBeenCalled(), { timeout: ASYNC_TIMEOUT_MS });
    expect(patched).not.toBeNull();
    expect(patched).toMatchObject({ autocompactPercent: 80, turnTimeoutMs: 1_800_000 });
  }, CELL_MODAL_TEST_TIMEOUT_MS);

  it('resets the form and starts a fresh draft when reopened', async () => {
    const cell: CellDetail = {
      id: 'c1',
      name: 'Alpha',
      masterEnabled: true,
      masterIntervalMinutes: 7,
      maxConcurrent: 3,
      harness: null,
      model: null,
      effort: null,
      monthlyBudgetUsd: null,
      pauseOnExceeded: false,
      pauseOnUnknownCost: false,
      autocompactPercent: 80,
      turnTimeoutMs: null,
      process: baseProcess(),
      createdAt: 1,
    };
    const draftPuts: string[] = [];
    const draftDeletes: string[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        if (url === '/api/cells/c1') return jsonResponse(cell);
        if (url.startsWith('/api/cell-drafts/') && init?.method === 'PUT') {
          draftPuts.push(url);
          return jsonResponse({ id: 'draft-1', name: 'Draft' });
        }
        if (url.startsWith('/api/cell-drafts/') && init?.method === 'DELETE') {
          draftDeletes.push(url);
          return jsonResponse({ ok: true });
        }
        return jsonResponse({});
      }),
    );

    const view = (open: boolean) => (
      <CellModal
        open={open}
        cell={cell}
        commands={[]}
        onClose={() => {}}
        onSaved={() => {}}
        onError={() => {}}
      />
    );
    const { rerender } = render(view(true));

    const name = await screen.findByDisplayValue('Alpha');
    fireEvent.change(name, { target: { value: 'Edited' } });
    expect(screen.getByDisplayValue('Edited')).toBeInTheDocument();
    await waitFor(() => expect(draftPuts.length).toBeGreaterThan(0), {
      timeout: ASYNC_TIMEOUT_MS,
    });
    const firstDraft = draftPuts[0];

    rerender(view(false));
    await waitFor(() => expect(draftDeletes).toEqual([firstDraft]), {
      timeout: ASYNC_TIMEOUT_MS,
    });

    rerender(view(true));
    expect(await screen.findByDisplayValue('Alpha')).toBeInTheDocument();
    expect(screen.queryByDisplayValue('Edited')).toBeNull();
    await waitFor(() => expect(draftPuts.some((url) => url !== firstDraft)).toBe(true), {
      timeout: ASYNC_TIMEOUT_MS,
    });
  }, CELL_MODAL_TEST_TIMEOUT_MS);
});
