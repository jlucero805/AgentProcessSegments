import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { Board } from './Board';
import { fakeDataTransfer, jsonResponse, makeRequest } from './test/fixtures';
import { waitForUi } from './test/waitFor';
import { COLUMNS, type IndexAllResult, type Request } from './types';

// The board transitions cards and runs the Index all confirm flow. Give the slow
// async cases room under full-suite load while keeping them bounded.
const ASYNC_TIMEOUT_MS = 10_000;
const BOARD_TEST_TIMEOUT_MS = 30_000;

type IndexAllHandler = (body: Record<string, unknown>) => Response | Promise<Response>;

function parseBody(init?: RequestInit): Record<string, unknown> {
  return init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {};
}

function installFetch(store: Request[], indexAllHandler?: IndexAllHandler) {
  const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (url === '/api/requests?view=intake') {
      return jsonResponse(store.filter((r) => r.state === 'clarify' && !r.clarifyStarted));
    }
    if (url === '/api/requests?state=clarify') {
      return jsonResponse(store.filter((r) => r.state === 'clarify'));
    }
    if (url === '/api/requests?state=dispatch') {
      return jsonResponse(store.filter((r) => r.state === 'dispatch'));
    }
    if (url === '/api/requests?state=review') {
      return jsonResponse(store.filter((r) => r.state === 'review'));
    }
    if (url === '/api/requests?state=finalize') {
      return jsonResponse(store.filter((r) => r.state === 'finalize'));
    }
    if (url === '/api/requests/index-all') {
      const body = parseBody(init);
      if (indexAllHandler) return indexAllHandler(body);
      const affected = store.filter(
        (request) =>
          request.state === 'finalize' && (!body['cellId'] || request.cellId === body['cellId']),
      );
      for (const request of affected) request.state = 'done';
      const result: IndexAllResult = {
        indexed: affected.length,
        closed: affected.length,
        skipped: [],
        failed: [],
      };
      return jsonResponse(result);
    }
    if (url.endsWith('/transition')) return jsonResponse(store[0]);
    if (url.endsWith('/dispatch?detach=1')) return jsonResponse({ started: true });
    if (url.endsWith('/finalize?detach=1')) return jsonResponse({ started: true });
    if (url.endsWith('/clarify/start?detach=1')) return jsonResponse({ started: true });
    return jsonResponse([]);
  });
  vi.stubGlobal('fetch', fetchMock);
  return fetchMock;
}

interface PendingLoad {
  respond(snapshot: Request[]): void;
  fail(message: string, name?: string): void;
  signals: Array<AbortSignal | null | undefined>;
}

async function flushPromises(): Promise<void> {
  for (let i = 0; i < 20; i += 1) await Promise.resolve();
}

function requestsForQuery(url: string, store: Request[]): Request[] {
  const parsed = new URL(url, 'http://localhost');
  if (parsed.searchParams.get('view') === 'intake') {
    return store.filter((request) => request.state === 'clarify' && !request.clarifyStarted);
  }
  const state = parsed.searchParams.get('state');
  return state ? store.filter((request) => request.state === state) : store;
}

/**
 * Holds each six-column list load open so a test can resolve or reject batches
 * in any order, recording each request's abort signal. With `rejectOnAbort`,
 * aborting a request rejects its pending promise with an AbortError; the
 * default leaves pending requests resolvable so stale-load cases can settle
 * late ignoring abort. Non-list calls return immediately.
 */
function installControllableFetch(options: { rejectOnAbort?: boolean } = {}) {
  interface Batch {
    urls: string[];
    signals: Array<AbortSignal | null | undefined>;
    resolve: Array<(response: Response) => void>;
    reject: Array<(reason?: unknown) => void>;
  }
  const batches: PendingLoad[] = [];
  let open: Batch | null = null;

  const fetchMock = vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (url.startsWith('/api/requests?')) {
      let batch = open;
      if (batch === null || batch.urls.length === COLUMNS.length) {
        const next: Batch = { urls: [], signals: [], resolve: [], reject: [] };
        batch = next;
        open = next;
        batches.push({
          signals: next.signals,
          respond(snapshot) {
            next.urls.forEach((query, index) => {
              next.resolve[index]?.(jsonResponse(requestsForQuery(query, snapshot)));
            });
          },
          fail(message, name) {
            next.reject.forEach((reject) => {
              const error = new Error(message);
              if (name !== undefined) error.name = name;
              reject(error);
            });
          },
        });
      }
      batch.urls.push(url);
      const signal = init?.signal;
      batch.signals.push(signal);
      return new Promise<Response>((resolve, reject) => {
        let settled = false;
        const onAbort = () => {
          if (settled) return;
          settled = true;
          signal?.removeEventListener('abort', onAbort);
          reject(new DOMException('Aborted', 'AbortError'));
        };
        const settle = (finish: () => void) => {
          if (settled) return;
          settled = true;
          signal?.removeEventListener('abort', onAbort);
          finish();
        };
        batch.resolve.push((response) => settle(() => resolve(response)));
        batch.reject.push((reason) => settle(() => reject(reason)));
        if (options.rejectOnAbort && signal) {
          if (signal.aborted) onAbort();
          else signal.addEventListener('abort', onAbort, { once: true });
        }
      });
    }
    if (url.endsWith('/move')) return Promise.resolve(jsonResponse(makeRequest()));
    return Promise.resolve(jsonResponse([]));
  });
  vi.stubGlobal('fetch', fetchMock);
  return { fetchMock, batches };
}

function readOrder(): Array<string | undefined> {
  return screen
    .getAllByTestId(/^column-(intake|clarify|dispatch|review|merge|finalize)$/)
    .map((element) => element.getAttribute('data-testid')?.replace('column-', ''));
}

describe('Board', () => {
  it('renders intake and started clarify requests in their own columns', async () => {
    installFetch([
      makeRequest({ id: 'a', title: 'Groom this' }),
      makeRequest({ id: 'b', title: 'Build that', clarifyStarted: true }),
    ]);

    render(<Board cellId={null} onOpen={() => {}} onError={() => {}} />);

    expect(await screen.findByText('Groom this')).toBeInTheDocument();
    expect(screen.getByText('Build that')).toBeInTheDocument();
    expect(screen.getByTestId('column-intake')).toHaveTextContent('Groom this');
    expect(screen.getByTestId('column-clarify')).toHaveTextContent('Build that');
    expect(screen.getByTestId('column-intake')).not.toHaveTextContent('Build that');
  });

  it('filters by cell', async () => {
    installFetch([
      makeRequest({ id: 'a', title: 'Cell A card', cellId: 'c1' }),
      makeRequest({ id: 'b', title: 'Cell B card', cellId: 'c2' }),
    ]);

    render(<Board cellId="c1" onOpen={() => {}} onError={() => {}} />);

    expect(await screen.findByText('Cell A card')).toBeInTheDocument();
    expect(screen.queryByText('Cell B card')).not.toBeInTheDocument();
  });

  it('opens the drawer when a card is clicked', async () => {
    installFetch([makeRequest({ id: 'a', title: 'Groom this' })]);
    const onOpen = vi.fn();

    render(<Board cellId={null} onOpen={onOpen} onError={() => {}} />);
    const card = await screen.findByText('Groom this');
    expect(screen.getByTestId('request-card')).toHaveAttribute('data-request-id', 'a');
    fireEvent.click(card);

    expect(onOpen).toHaveBeenCalledWith('a');
  });

  it('transitions a card when it is dropped on another column', async () => {
    const fetchMock = installFetch([
      makeRequest({ id: 'b', title: 'Build that', state: 'dispatch', clarifyStarted: true }),
    ]);

    render(<Board cellId={null} onOpen={() => {}} onError={() => {}} />);
    const card = (await screen.findByText('Build that')).closest('button');
    expect(card).not.toBeNull();

    const transfer = fakeDataTransfer();
    fireEvent.dragStart(card as HTMLElement, { dataTransfer: transfer });
    fireEvent.drop(screen.getByTestId('column-review'), { dataTransfer: transfer });

    await waitFor(() => {
      const call = fetchMock.mock.calls.find(([url]) => String(url).endsWith('/move'));
      expect(call).toBeTruthy();
    });

    const call = fetchMock.mock.calls.find(([url]) => String(url).endsWith('/move'));
    if (!call) throw new Error('expected a move call');
    const init = call[1]!;
    expect(init.method).toBe('POST');
    expect(init.body).toBe(JSON.stringify({ state: 'review' }));
  });

  it('reorders columns by dragging a header or pressing the arrow keys and persists the order', async () => {
    installFetch([]);
    window.localStorage.clear();
    render(<Board cellId={null} onOpen={() => {}} onError={() => {}} />);
    await screen.findByTestId('column-intake');
    const handle = screen.getByTestId('column-handle-review');
    expect(handle).toHaveAttribute('title', 'Drag to reorder columns');
    expect(handle).toHaveAttribute('draggable', 'true');
    expect(handle).toHaveAttribute('aria-keyshortcuts', 'ArrowLeft ArrowRight');
    expect(screen.getByRole('button', { name: /review column.*arrow keys/i })).toBe(handle);

    const transfer = fakeDataTransfer();
    fireEvent.dragStart(handle, { dataTransfer: transfer });
    expect(transfer.getData('application/x-aps-column')).toBe('review');
    fireEvent.drop(screen.getByTestId('column-intake'), { dataTransfer: transfer });

    await waitFor(() =>
      expect(readOrder()).toEqual(['review', 'intake', 'clarify', 'dispatch', 'merge', 'finalize']),
    );
    expect(
      JSON.parse(window.localStorage.getItem('aps-board-column-order:v1') ?? '[]'),
    ).toEqual(readOrder());

    handle.focus();
    expect(handle).toHaveFocus();
    fireEvent.keyDown(handle, { key: 'ArrowRight' });
    expect(readOrder()).toEqual(['intake', 'review', 'clarify', 'dispatch', 'merge', 'finalize']);
    expect(
      JSON.parse(window.localStorage.getItem('aps-board-column-order:v1') ?? '[]'),
    ).toEqual(readOrder());
    expect(screen.getByRole('status')).toHaveTextContent('Moved Review to position 2 of 6.');
    expect(handle).toHaveFocus();

    fireEvent.keyDown(handle, { key: 'ArrowLeft' });
    expect(readOrder()).toEqual(['review', 'intake', 'clarify', 'dispatch', 'merge', 'finalize']);
    expect(
      JSON.parse(window.localStorage.getItem('aps-board-column-order:v1') ?? '[]'),
    ).toEqual(readOrder());
    expect(screen.getByRole('status')).toHaveTextContent('Moved Review to position 1 of 6.');
    expect(handle).toHaveFocus();
    window.localStorage.clear();
  });

  it('moves a lane past its immediate right neighbor when it is dropped on it', async () => {
    installFetch([]);
    window.localStorage.clear();
    render(<Board cellId={null} onOpen={() => {}} onError={() => {}} />);
    await screen.findByTestId('column-intake');

    const transfer = fakeDataTransfer();
    fireEvent.dragStart(screen.getByTestId('column-handle-intake'), { dataTransfer: transfer });
    fireEvent.drop(screen.getByTestId('column-clarify'), { dataTransfer: transfer });

    await waitFor(() =>
      expect(readOrder()).toEqual([
        'clarify',
        'intake',
        'dispatch',
        'review',
        'merge',
        'finalize',
      ]),
    );
    expect(JSON.parse(window.localStorage.getItem('aps-board-column-order:v1') ?? '[]')).toEqual(
      readOrder(),
    );
    window.localStorage.clear();
  });

  it('lands a lane in the last slot and still inserts it before a leftward target', async () => {
    installFetch([]);
    window.localStorage.clear();
    render(<Board cellId={null} onOpen={() => {}} onError={() => {}} />);
    await screen.findByTestId('column-intake');
    const handle = screen.getByTestId('column-handle-intake');

    const forward = fakeDataTransfer();
    fireEvent.dragStart(handle, { dataTransfer: forward });
    fireEvent.drop(screen.getByTestId('column-finalize'), { dataTransfer: forward });

    await waitFor(() =>
      expect(readOrder()).toEqual([
        'clarify',
        'dispatch',
        'review',
        'merge',
        'finalize',
        'intake',
      ]),
    );
    expect(JSON.parse(window.localStorage.getItem('aps-board-column-order:v1') ?? '[]')).toEqual(
      readOrder(),
    );

    const back = fakeDataTransfer();
    fireEvent.dragStart(handle, { dataTransfer: back });
    fireEvent.drop(screen.getByTestId('column-merge'), { dataTransfer: back });

    await waitFor(() =>
      expect(readOrder()).toEqual([
        'clarify',
        'dispatch',
        'review',
        'intake',
        'merge',
        'finalize',
      ]),
    );
    expect(JSON.parse(window.localStorage.getItem('aps-board-column-order:v1') ?? '[]')).toEqual(
      readOrder(),
    );
    window.localStorage.clear();
  });

  it('keeps the order when a lane is dropped on itself', async () => {
    installFetch([]);
    window.localStorage.clear();
    render(<Board cellId={null} onOpen={() => {}} onError={() => {}} />);
    await screen.findByTestId('column-intake');

    const transfer = fakeDataTransfer();
    fireEvent.dragStart(screen.getByTestId('column-handle-review'), { dataTransfer: transfer });
    fireEvent.drop(screen.getByTestId('column-review'), { dataTransfer: transfer });

    expect(readOrder()).toEqual([...COLUMNS]);
    expect(window.localStorage.getItem('aps-board-column-order:v1')).toBeNull();
    window.localStorage.clear();
  });

  it('keeps the lane order when an arrow key is pressed at either end', async () => {
    installFetch([]);
    window.localStorage.clear();
    render(<Board cellId={null} onOpen={() => {}} onError={() => {}} />);
    await screen.findByTestId('column-intake');
    const first = screen.getByRole('button', { name: /requests column.*arrow keys/i });
    first.focus();
    fireEvent.keyDown(first, { key: 'ArrowLeft' });
    expect(readOrder()).toEqual(['intake', 'clarify', 'dispatch', 'review', 'merge', 'finalize']);
    expect(window.localStorage.getItem('aps-board-column-order:v1')).toBeNull();
    expect(screen.getByRole('status')).toHaveTextContent('Requests is already the first column.');
    expect(first).toHaveFocus();

    const last = screen.getByRole('button', { name: /finalize column.*arrow keys/i });
    last.focus();
    fireEvent.keyDown(last, { key: 'ArrowRight' });
    expect(readOrder()).toEqual(['intake', 'clarify', 'dispatch', 'review', 'merge', 'finalize']);
    expect(window.localStorage.getItem('aps-board-column-order:v1')).toBeNull();
    expect(screen.getByRole('status')).toHaveTextContent('Finalize is already the last column.');
    expect(last).toHaveFocus();
  });

  it('ignores a column drop with an unknown payload', async () => {
    const fetchMock = installFetch([]);
    const seededOrder = ['review', 'intake', 'clarify', 'dispatch', 'merge', 'finalize'];
    window.localStorage.clear();
    window.localStorage.setItem('aps-board-column-order:v1', JSON.stringify(seededOrder));
    render(<Board cellId={null} onOpen={() => {}} onError={() => {}} />);
    await screen.findByTestId('column-intake');

    fireEvent.dragStart(screen.getByTestId('column-handle-review'), {
      dataTransfer: fakeDataTransfer(),
    });
    const transfer = fakeDataTransfer();
    transfer.setData('application/x-aps-column', 'bogus');
    fireEvent.drop(screen.getByTestId('column-intake'), { dataTransfer: transfer });

    expect(readOrder()).toEqual(seededOrder);
    expect(screen.queryByTestId('column-bogus')).toBeNull();
    expect(window.localStorage.getItem('aps-board-column-order:v1')).toBe(
      JSON.stringify(seededOrder),
    );
    expect(fetchMock.mock.calls.some(([url]) => String(url).endsWith('/move'))).toBe(false);
    window.localStorage.clear();
  });

  it('does not move a request when an unknown lane payload also carries text/plain', async () => {
    const fetchMock = installFetch([makeRequest({ id: 'a', title: 'Groom this' })]);
    window.localStorage.clear();
    render(<Board cellId={null} onOpen={() => {}} onError={() => {}} />);
    await screen.findByText('Groom this');

    const transfer = fakeDataTransfer();
    transfer.setData('application/x-aps-column', 'archive');
    transfer.setData('text/plain', 'a');
    fireEvent.dragStart(screen.getByTestId('column-handle-merge'), {
      dataTransfer: fakeDataTransfer(),
    });
    fireEvent.drop(screen.getByTestId('column-review'), { dataTransfer: transfer });

    expect(fetchMock.mock.calls.some(([url]) => String(url).endsWith('/move'))).toBe(false);
    expect(screen.getByTestId('column-intake')).toHaveTextContent('Groom this');
    window.localStorage.clear();
  });

  it('ignores an external text drop on a lane', async () => {
    const fetchMock = installFetch([makeRequest({ id: 'a', title: 'Groom this' })]);
    const onError = vi.fn();
    window.localStorage.clear();
    render(<Board cellId={null} onOpen={() => {}} onError={onError} />);
    await screen.findByText('Groom this');

    const transfer = fakeDataTransfer();
    // Matches a real request id on purpose: the board must not trust external text.
    transfer.setData('text/plain', 'a');
    const handled = fireEvent.drop(screen.getByTestId('column-review'), {
      dataTransfer: transfer,
    });

    // The browser keeps its own drop behaviour for a drag that did not start here.
    expect(handled).toBe(true);
    expect(fetchMock.mock.calls.some(([url]) => String(url).endsWith('/move'))).toBe(false);
    expect(onError).not.toHaveBeenCalled();
    expect(screen.getByTestId('column-intake')).toHaveTextContent('Groom this');
    window.localStorage.clear();
  });

  it('does not reuse a card drag that ended before the drop', async () => {
    const fetchMock = installFetch([makeRequest({ id: 'a', title: 'Groom this' })]);
    window.localStorage.clear();
    render(<Board cellId={null} onOpen={() => {}} onError={() => {}} />);
    const card = (await screen.findByText('Groom this')).closest('button');
    expect(card).not.toBeNull();

    fireEvent.dragStart(card as HTMLElement, { dataTransfer: fakeDataTransfer() });
    fireEvent.dragEnd(card as HTMLElement);
    fireEvent.drop(screen.getByTestId('column-review'), { dataTransfer: fakeDataTransfer() });

    expect(fetchMock.mock.calls.some(([url]) => String(url).endsWith('/move'))).toBe(false);
    expect(screen.getByTestId('column-intake')).toHaveTextContent('Groom this');
    window.localStorage.clear();
  });

  it('carries the card id on a private drag type instead of text/plain', async () => {
    installFetch([makeRequest({ id: 'a', title: 'Groom this' })]);
    window.localStorage.clear();
    render(<Board cellId={null} onOpen={() => {}} onError={() => {}} />);
    const card = (await screen.findByText('Groom this')).closest('button');
    expect(card).not.toBeNull();

    const transfer = fakeDataTransfer();
    fireEvent.dragStart(card as HTMLElement, { dataTransfer: transfer });

    expect(transfer.getData('text/plain')).toBe('');
    expect(transfer.getData('application/x-aps-request')).toBe('a');
    window.localStorage.clear();
  });

  it('does not reorder lanes for a lane payload that no lane drag started', async () => {
    installFetch([]);
    window.localStorage.clear();
    const seededOrder = ['review', 'intake', 'clarify', 'dispatch', 'merge', 'finalize'];
    window.localStorage.setItem('aps-board-column-order:v1', JSON.stringify(seededOrder));
    render(<Board cellId={null} onOpen={() => {}} onError={() => {}} />);
    await screen.findByTestId('column-intake');

    const transfer = fakeDataTransfer();
    transfer.setData('application/x-aps-column', 'review');
    const handled = fireEvent.drop(screen.getByTestId('column-intake'), {
      dataTransfer: transfer,
    });

    expect(handled).toBe(true);
    expect(readOrder()).toEqual(seededOrder);
    expect(window.localStorage.getItem('aps-board-column-order:v1')).toBe(
      JSON.stringify(seededOrder),
    );
    window.localStorage.clear();
  });

  it('offers no drop affordance to a drag from outside the board', async () => {
    installFetch([makeRequest({ id: 'a', title: 'Groom this' })]);
    window.localStorage.clear();
    render(<Board cellId={null} onOpen={() => {}} onError={() => {}} />);
    await screen.findByText('Groom this');
    const lane = screen.getByTestId('column-review');

    const handled = fireEvent.dragOver(lane, { dataTransfer: fakeDataTransfer() });

    expect(handled).toBe(true);
    expect(lane.className).not.toContain('border-zinc-700');
    window.localStorage.clear();
  });

  it('restores a saved lane order on mount', async () => {
    installFetch([]);
    window.localStorage.clear();
    const savedOrder = ['merge', 'finalize', 'review', 'intake', 'clarify', 'dispatch'];
    window.localStorage.setItem('aps-board-column-order:v1', JSON.stringify(savedOrder));
    render(<Board cellId={null} onOpen={() => {}} onError={() => {}} />);
    await screen.findByTestId('column-intake');

    expect(readOrder()).toEqual(savedOrder);
    window.localStorage.clear();
  });

  it('applies a restored lane order to keyboard moves', async () => {
    installFetch([]);
    window.localStorage.clear();
    const savedOrder = ['finalize', 'intake', 'clarify', 'dispatch', 'merge', 'review'];
    window.localStorage.setItem('aps-board-column-order:v1', JSON.stringify(savedOrder));
    render(<Board cellId={null} onOpen={() => {}} onError={() => {}} />);
    await screen.findByTestId('column-intake');
    const handle = screen.getByTestId('column-handle-review');
    handle.focus();

    fireEvent.keyDown(handle, { key: 'ArrowRight' });

    expect(screen.getByRole('status')).toHaveTextContent('Review is already the last column.');
    expect(readOrder()).toEqual(savedOrder);
    expect(window.localStorage.getItem('aps-board-column-order:v1')).toBe(
      JSON.stringify(savedOrder),
    );
  });

  it.each<[string, string | null, boolean]>([
    ['a missing key', null, false],
    ['invalid JSON', 'not-json', false],
    ['a non-array value', '{}', false],
    ['a short array', JSON.stringify(['review', 'intake', 'clarify', 'dispatch', 'merge']), false],
    ['a long array', JSON.stringify([...COLUMNS, 'review']), false],
    [
      'a non-string lane',
      JSON.stringify(['review', 1, 'clarify', 'dispatch', 'merge', 'finalize']),
      false,
    ],
    [
      'an unknown lane',
      JSON.stringify(['review', 'intake', 'clarify', 'dispatch', 'merge', 'archive']),
      false,
    ],
    [
      'a duplicate lane',
      JSON.stringify(['review', 'review', 'clarify', 'dispatch', 'merge', 'finalize']),
      false,
    ],
    ['unreadable storage', null, true],
  ])('falls back to the default order for %s', async (_name, saved, throws) => {
    installFetch([]);
    window.localStorage.clear();
    if (!throws && saved !== null) {
      window.localStorage.setItem('aps-board-column-order:v1', saved);
    }
    const getItem = throws
      ? vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => {
          throw new Error('storage blocked');
        })
      : null;

    try {
      render(<Board cellId={null} onOpen={() => {}} onError={() => {}} />);
      await screen.findByTestId('column-intake');
    } finally {
      getItem?.mockRestore();
    }

    expect(readOrder()).toEqual([...COLUMNS]);
    window.localStorage.clear();
  });

  it('moves a card to Implement without starting a turn', async () => {
    const fetchMock = installFetch([
      makeRequest({ id: 'c', title: 'Kick off', clarifyStarted: true }),
    ]);

    render(<Board cellId={null} onOpen={() => {}} onError={() => {}} />);
    const card = (await screen.findByText('Kick off')).closest('button');
    expect(card).not.toBeNull();

    const transfer = fakeDataTransfer();
    fireEvent.dragStart(card as HTMLElement, { dataTransfer: transfer });
    fireEvent.drop(screen.getByTestId('column-dispatch'), { dataTransfer: transfer });

    await waitFor(() => {
      const call = fetchMock.mock.calls.find(([url]) => String(url).endsWith('/move'));
      expect(call?.[1]?.body).toBe(JSON.stringify({ state: 'dispatch' }));
    });
    expect(
      fetchMock.mock.calls.some(([url]) => String(url).includes('/dispatch')),
    ).toBe(false);
  });

  it('moves a card directly across lanes', async () => {
    const fetchMock = installFetch([
      makeRequest({ id: 'd', title: 'No shortcuts', clarifyStarted: true }),
    ]);
    const onError = vi.fn();

    render(<Board cellId={null} onOpen={() => {}} onError={onError} />);
    const card = (await screen.findByText('No shortcuts')).closest('button');
    expect(card).not.toBeNull();

    const transfer = fakeDataTransfer();
    fireEvent.dragStart(card as HTMLElement, { dataTransfer: transfer });
    fireEvent.drop(screen.getByTestId('column-finalize'), { dataTransfer: transfer });

    await waitFor(() => {
      const call = fetchMock.mock.calls.find(([url]) => String(url).endsWith('/move'));
      expect(call?.[1]?.body).toBe(JSON.stringify({ state: 'finalize' }));
    });
    expect(onError).not.toHaveBeenCalled();
  });

  it('ignores an older load that resolves after a newer load', async () => {
    const { batches } = installControllableFetch();
    const initial = [
      makeRequest({ id: 'lane', title: 'Lane card', clarifyStarted: true, state: 'clarify' }),
    ];
    const older = [
      ...initial,
      makeRequest({ id: 'old', title: 'Only older', state: 'review' }),
    ];
    const newer = [
      makeRequest({ id: 'lane', title: 'Lane card', clarifyStarted: true, state: 'dispatch' }),
      makeRequest({ id: 'new', title: 'Only newer', state: 'review' }),
    ];
    const { rerender } = render(<Board cellId={null} onOpen={() => {}} onError={() => {}} />);
    await waitFor(() => expect(batches).toHaveLength(1));
    await act(async () => {
      batches[0].respond(initial);
      await flushPromises();
    });
    expect(screen.getByTestId('column-clarify')).toHaveTextContent('Lane card');

    rerender(<Board cellId={null} onOpen={() => {}} onError={() => {}} />);
    await waitFor(() => expect(batches).toHaveLength(2));
    rerender(<Board cellId={null} onOpen={() => {}} onError={() => {}} />);
    await waitFor(() => expect(batches).toHaveLength(3));
    await act(async () => {
      batches[2].respond(newer);
      await flushPromises();
    });
    expect(screen.getByTestId('column-dispatch')).toHaveTextContent('Lane card');
    expect(screen.getByText('Only newer')).toBeInTheDocument();

    await act(async () => {
      batches[1].respond(older);
      await flushPromises();
    });
    expect(screen.getByTestId('column-dispatch')).toHaveTextContent('Lane card');
    expect(screen.getByTestId('column-clarify')).not.toHaveTextContent('Lane card');
    expect(screen.queryByText('Only older')).not.toBeInTheDocument();
    expect(screen.getByText('Only newer')).toBeInTheDocument();
  });

  it('does not let a delayed working poll overwrite a newer move reload', async () => {
    vi.useFakeTimers();
    try {
      const { batches, fetchMock } = installControllableFetch();
      render(<Board cellId={null} onOpen={() => {}} onError={() => {}} />);
      await waitForUi(() => expect(batches).toHaveLength(1));
      const working = makeRequest({
        id: 'w',
        title: 'Working card',
        clarifyStarted: true,
        agentStatus: 'working',
      });
      await act(async () => {
        batches[0].respond([working]);
        await flushPromises();
      });
      expect(screen.getByTestId('column-clarify')).toHaveTextContent('Working card');

      act(() => vi.advanceTimersByTime(5000));
      await waitForUi(() => expect(batches).toHaveLength(2));

      const card = screen.getByText('Working card').closest('button');
      expect(card).not.toBeNull();
      const transfer = fakeDataTransfer();
      fireEvent.dragStart(card as HTMLElement, { dataTransfer: transfer });
      fireEvent.drop(screen.getByTestId('column-review'), { dataTransfer: transfer });
      await waitForUi(() => expect(batches).toHaveLength(3));

      await act(async () => {
        batches[2].respond([{ ...working, state: 'review' }]);
        await flushPromises();
      });
      expect(screen.getByTestId('column-review')).toHaveTextContent('Working card');
      expect(screen.getByTestId('column-clarify')).not.toHaveTextContent('Working card');

      await act(async () => {
        batches[1].respond([
          working,
          makeRequest({ id: 'stale', title: 'Stale only', clarifyStarted: true }),
        ]);
        await flushPromises();
      });
      expect(screen.getByTestId('column-review')).toHaveTextContent('Working card');
      expect(screen.getByTestId('column-clarify')).not.toHaveTextContent('Working card');
      expect(screen.queryByText('Stale only')).not.toBeInTheDocument();
      expect(fetchMock.mock.calls.some(([url]) => String(url).endsWith('/move'))).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it('does not let a stale poll clear an active card drag', async () => {
    vi.useFakeTimers();
    try {
      const { batches, fetchMock } = installControllableFetch();
      render(<Board cellId={null} onOpen={() => {}} onError={() => {}} />);
      await waitForUi(() => expect(batches).toHaveLength(1));
      const working = makeRequest({
        id: 'w',
        title: 'Working card',
        clarifyStarted: true,
        agentStatus: 'working',
      });
      await act(async () => {
        batches[0].respond([working]);
        await flushPromises();
      });
      const card = screen.getByText('Working card').closest('button');
      expect(card).not.toBeNull();
      fireEvent.dragStart(card as HTMLElement, { dataTransfer: fakeDataTransfer() });

      act(() => vi.advanceTimersByTime(5000));
      await waitForUi(() => expect(batches).toHaveLength(2));
      act(() => vi.advanceTimersByTime(5000));
      await waitForUi(() => expect(batches).toHaveLength(3));

      await act(async () => {
        batches[2].respond([working]);
        await flushPromises();
      });
      await act(async () => {
        batches[1].respond([]);
        await flushPromises();
      });
      expect(screen.getByText('Working card')).toBeInTheDocument();

      fireEvent.drop(screen.getByTestId('column-review'), { dataTransfer: fakeDataTransfer() });
      await waitForUi(() =>
        expect(fetchMock.mock.calls.some(([url]) => String(url).endsWith('/move'))).toBe(true),
      );
    } finally {
      vi.useRealTimers();
    }
  });

  it('ignores a stale load failure after a newer load succeeds', async () => {
    const { batches } = installControllableFetch();
    const firstError = vi.fn();
    const staleError = vi.fn();
    const latestError = vi.fn();
    const { rerender } = render(
      <Board cellId={null} onOpen={() => {}} onError={firstError} />,
    );
    await waitFor(() => expect(batches).toHaveLength(1));
    await act(async () => {
      batches[0].respond([
        makeRequest({ id: 'a', title: 'Settled card', clarifyStarted: true, state: 'clarify' }),
      ]);
      await flushPromises();
    });

    rerender(<Board cellId={null} onOpen={() => {}} onError={staleError} />);
    await waitFor(() => expect(batches).toHaveLength(2));
    rerender(<Board cellId={null} onOpen={() => {}} onError={latestError} />);
    await waitFor(() => expect(batches).toHaveLength(3));
    await act(async () => {
      batches[2].respond([
        makeRequest({ id: 'a', title: 'Settled card', clarifyStarted: true, state: 'review' }),
      ]);
      await flushPromises();
    });
    await act(async () => {
      batches[1].fail('stale failure');
      await flushPromises();
    });

    expect(staleError).not.toHaveBeenCalled();
    expect(latestError).not.toHaveBeenCalled();
    expect(screen.getByTestId('column-review')).toHaveTextContent('Settled card');
  });

  it('keeps the last snapshot and reports once when the newest load fails', async () => {
    const { batches } = installControllableFetch();
    const olderError = vi.fn();
    const latestError = vi.fn();
    const { rerender } = render(<Board cellId={null} onOpen={() => {}} onError={() => {}} />);
    await waitFor(() => expect(batches).toHaveLength(1));
    await act(async () => {
      batches[0].respond([
        makeRequest({ id: 'a', title: 'Last good', clarifyStarted: true, state: 'clarify' }),
      ]);
      await flushPromises();
    });

    rerender(<Board cellId={null} onOpen={() => {}} onError={olderError} />);
    await waitFor(() => expect(batches).toHaveLength(2));
    rerender(<Board cellId={null} onOpen={() => {}} onError={latestError} />);
    await waitFor(() => expect(batches).toHaveLength(3));
    await act(async () => {
      batches[2].fail('newest failed');
      await flushPromises();
    });

    expect(latestError).toHaveBeenCalledTimes(1);
    expect(latestError).toHaveBeenCalledWith('newest failed');
    expect(olderError).not.toHaveBeenCalled();
    expect(screen.getByTestId('column-clarify')).toHaveTextContent('Last good');

    await act(async () => {
      batches[1].respond([
        makeRequest({ id: 'a', title: 'Too old', clarifyStarted: true, state: 'review' }),
      ]);
      await flushPromises();
    });
    expect(screen.getByTestId('column-clarify')).toHaveTextContent('Last good');
    expect(screen.queryByText('Too old')).not.toBeInTheDocument();
    expect(olderError).not.toHaveBeenCalled();
  });

  it('ignores loads that settle after unmount', async () => {
    const { batches } = installControllableFetch();
    const onError = vi.fn();
    const first = render(<Board cellId={null} onOpen={() => {}} onError={onError} />);
    await waitFor(() => expect(batches).toHaveLength(1));
    first.unmount();
    await act(async () => {
      batches[0].respond([
        makeRequest({ id: 'a', title: 'After unmount', clarifyStarted: true }),
      ]);
      await flushPromises();
    });
    expect(onError).not.toHaveBeenCalled();

    const second = render(<Board cellId={null} onOpen={() => {}} onError={onError} />);
    await waitFor(() => expect(batches).toHaveLength(2));
    second.unmount();
    await act(async () => {
      batches[1].fail('after unmount');
      await flushPromises();
    });
    expect(onError).not.toHaveBeenCalled();
  });

  it('shares one signal across each six-query batch and aborts the previous batch', async () => {
    const { batches } = installControllableFetch({ rejectOnAbort: true });
    const onError = vi.fn();
    const view = render(
      <Board cellId={null} onOpen={() => {}} onError={(message) => onError(message)} />,
    );
    await waitFor(() => expect(batches).toHaveLength(1));
    expect(batches[0].signals).toHaveLength(COLUMNS.length);
    const firstSignal = batches[0].signals[0];
    expect(firstSignal).toBeInstanceOf(AbortSignal);
    expect(batches[0].signals.every((signal) => signal === firstSignal)).toBe(true);
    expect(firstSignal?.aborted).toBe(false);

    view.rerender(
      <Board cellId={null} onOpen={() => {}} onError={(message) => onError(message)} />,
    );
    await waitFor(() => expect(batches).toHaveLength(2));
    expect(firstSignal?.aborted).toBe(true);
    expect(batches[1].signals).toHaveLength(COLUMNS.length);
    const secondSignal = batches[1].signals[0];
    expect(secondSignal).toBeInstanceOf(AbortSignal);
    expect(secondSignal).not.toBe(firstSignal);
    expect(batches[1].signals.every((signal) => signal === secondSignal)).toBe(true);
    expect(secondSignal?.aborted).toBe(false);

    await act(async () => {
      await flushPromises();
    });
    expect(onError).not.toHaveBeenCalled();

    await act(async () => {
      batches[1].respond([makeRequest({ id: 'fresh', title: 'Fresh load', state: 'review' })]);
      await flushPromises();
    });
    expect(screen.getByTestId('column-review')).toHaveTextContent('Fresh load');
    expect(onError).not.toHaveBeenCalled();
  });

  it('aborts an in-flight working poll when a newer reload starts', async () => {
    vi.useFakeTimers();
    try {
      const { batches } = installControllableFetch({ rejectOnAbort: true });
      const onError = vi.fn();
      const working = makeRequest({
        id: 'w',
        title: 'Working card',
        clarifyStarted: true,
        agentStatus: 'working',
      });
      const view = render(
        <Board cellId={null} onOpen={() => {}} onError={(message) => onError(message)} />,
      );
      await waitForUi(() => expect(batches).toHaveLength(1));
      await act(async () => {
        batches[0].respond([working]);
        await flushPromises();
      });
      expect(screen.getByTestId('column-clarify')).toHaveTextContent('Working card');

      act(() => vi.advanceTimersByTime(5000));
      await waitForUi(() => expect(batches).toHaveLength(2));
      const pollSignal = batches[1].signals[0];
      expect(pollSignal).toBeInstanceOf(AbortSignal);
      expect(pollSignal?.aborted).toBe(false);

      view.rerender(
        <Board cellId={null} onOpen={() => {}} onError={(message) => onError(message)} />,
      );
      await waitForUi(() => expect(batches).toHaveLength(3));
      expect(pollSignal?.aborted).toBe(true);

      await act(async () => {
        batches[2].respond([
          makeRequest({
            id: 'w',
            title: 'Working card',
            clarifyStarted: true,
            state: 'review',
            agentStatus: 'working',
          }),
        ]);
        await flushPromises();
      });
      expect(screen.getByTestId('column-review')).toHaveTextContent('Working card');
      expect(screen.getByTestId('column-clarify')).not.toHaveTextContent('Working card');
      expect(onError).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  }, BOARD_TEST_TIMEOUT_MS);

  it('aborts the active load on unmount', async () => {
    const { batches } = installControllableFetch({ rejectOnAbort: true });
    const onError = vi.fn();
    const view = render(<Board cellId={null} onOpen={() => {}} onError={onError} />);
    await waitFor(() => expect(batches).toHaveLength(1));
    const signal = batches[0].signals[0];
    expect(signal?.aborted).toBe(false);

    view.unmount();
    expect(signal?.aborted).toBe(true);
    await act(async () => {
      await flushPromises();
    });
    expect(onError).not.toHaveBeenCalled();
  });

  it('does not let an aborted load clear a newer load loading state', async () => {
    const { batches } = installControllableFetch({ rejectOnAbort: true });
    const firstError = vi.fn();
    const secondError = vi.fn();
    const view = render(<Board cellId={null} onOpen={() => {}} onError={firstError} />);
    await waitFor(() => expect(batches).toHaveLength(1));
    expect(screen.getByText(/Loading the floor/)).toBeInTheDocument();

    view.rerender(<Board cellId={null} onOpen={() => {}} onError={secondError} />);
    await waitFor(() => expect(batches).toHaveLength(2));
    expect(batches[0].signals[0]?.aborted).toBe(true);
    await act(async () => {
      await flushPromises();
    });
    expect(screen.getByText(/Loading the floor/)).toBeInTheDocument();
    expect(firstError).not.toHaveBeenCalled();
    expect(secondError).not.toHaveBeenCalled();

    await act(async () => {
      batches[1].respond([makeRequest({ id: 'n', title: 'Newest card', state: 'dispatch' })]);
      await flushPromises();
    });
    expect(screen.getByText('Newest card')).toBeInTheDocument();
    expect(screen.queryByText(/Loading the floor/)).not.toBeInTheDocument();
    expect(firstError).not.toHaveBeenCalled();
    expect(secondError).not.toHaveBeenCalled();
  });

  it('keeps an active card drag when a superseded load aborts', async () => {
    const { batches, fetchMock } = installControllableFetch({ rejectOnAbort: true });
    const firstError = vi.fn();
    const secondError = vi.fn();
    const thirdError = vi.fn();
    const working = makeRequest({
      id: 'w',
      title: 'Working card',
      clarifyStarted: true,
      agentStatus: 'working',
    });
    const view = render(<Board cellId={null} onOpen={() => {}} onError={firstError} />);
    await waitFor(() => expect(batches).toHaveLength(1));
    await act(async () => {
      batches[0].respond([working]);
      await flushPromises();
    });
    const card = screen.getByText('Working card').closest('button');
    expect(card).not.toBeNull();
    fireEvent.dragStart(card as HTMLElement, { dataTransfer: fakeDataTransfer() });
    expect(card).toHaveClass('opacity-50');

    view.rerender(<Board cellId={null} onOpen={() => {}} onError={secondError} />);
    await waitFor(() => expect(batches).toHaveLength(2));
    view.rerender(<Board cellId={null} onOpen={() => {}} onError={thirdError} />);
    await waitFor(() => expect(batches).toHaveLength(3));
    expect(batches[1].signals[0]?.aborted).toBe(true);
    await act(async () => {
      await flushPromises();
    });
    expect(card).toHaveClass('opacity-50');
    expect(firstError).not.toHaveBeenCalled();
    expect(secondError).not.toHaveBeenCalled();
    expect(thirdError).not.toHaveBeenCalled();

    await act(async () => {
      batches[2].respond([working]);
      await flushPromises();
    });
    expect(card).toHaveClass('opacity-50');
    fireEvent.drop(screen.getByTestId('column-review'), { dataTransfer: fakeDataTransfer() });
    await waitFor(() =>
      expect(fetchMock.mock.calls.some(([url]) => String(url).endsWith('/move'))).toBe(true),
    );
  });

  it('still reports a genuine failure from the newest non-aborted load once', async () => {
    const { batches } = installControllableFetch({ rejectOnAbort: true });
    const firstError = vi.fn();
    const secondError = vi.fn();
    const thirdError = vi.fn();
    const initial = makeRequest({ id: 'a', title: 'Settled card', clarifyStarted: true });
    const view = render(<Board cellId={null} onOpen={() => {}} onError={firstError} />);
    await waitFor(() => expect(batches).toHaveLength(1));
    await act(async () => {
      batches[0].respond([initial]);
      await flushPromises();
    });

    view.rerender(<Board cellId={null} onOpen={() => {}} onError={secondError} />);
    await waitFor(() => expect(batches).toHaveLength(2));
    view.rerender(<Board cellId={null} onOpen={() => {}} onError={thirdError} />);
    await waitFor(() => expect(batches).toHaveLength(3));
    expect(batches[1].signals[0]?.aborted).toBe(true);
    await act(async () => {
      batches[2].fail('newest failed');
      await flushPromises();
    });
    expect(thirdError).toHaveBeenCalledTimes(1);
    expect(thirdError).toHaveBeenCalledWith('newest failed');
    expect(firstError).not.toHaveBeenCalled();
    expect(secondError).not.toHaveBeenCalled();
    expect(screen.getByText('Settled card')).toBeInTheDocument();
  });

  it('treats a newest-load AbortError as silent', async () => {
    const { batches } = installControllableFetch({ rejectOnAbort: true });
    const onError = vi.fn();
    render(<Board cellId={null} onOpen={() => {}} onError={onError} />);
    await waitFor(() => expect(batches).toHaveLength(1));
    expect(batches[0].signals[0]?.aborted).toBe(false);

    await act(async () => {
      batches[0].fail('aborted', 'AbortError');
      await flushPromises();
    });
    expect(onError).not.toHaveBeenCalled();
    expect(screen.getByTestId('column-intake')).toBeInTheDocument();
  });

  it('shows Index all only in Finalize and requires a second click', async () => {
    const fetchMock = installFetch([
      makeRequest({ id: 'f', title: 'Final card', state: 'finalize', digest: 'Keep this' }),
    ]);

    render(<Board cellId={null} onOpen={() => {}} onError={() => {}} />);
    await screen.findByText('Final card', undefined, { timeout: ASYNC_TIMEOUT_MS });
    const finalize = screen.getByTestId('column-finalize');
    const button = within(finalize).getByRole('button', {
      name: 'Index all finalize requests',
    });
    expect(button).toHaveTextContent('Index all');
    expect(
      within(screen.getByTestId('column-review')).queryByRole('button', { name: /index all/i }),
    ).toBeNull();

    fireEvent.click(button);
    expect(button).toHaveTextContent('Confirm index all?');
    expect(fetchMock.mock.calls.some(([url]) => String(url).endsWith('/index-all'))).toBe(false);

    fireEvent.click(button);
    await waitFor(() => {
      expect(fetchMock.mock.calls.some(([url]) => String(url).endsWith('/index-all'))).toBe(true);
    }, { timeout: ASYNC_TIMEOUT_MS });

    expect(await within(finalize).findByRole('status', undefined, { timeout: ASYNC_TIMEOUT_MS })).toHaveTextContent('Indexed 1');
    expect(within(finalize).getByRole('status')).toHaveTextContent('closed 1');
    await waitFor(() => expect(screen.queryByText('Final card')).not.toBeInTheDocument(), { timeout: ASYNC_TIMEOUT_MS });
  }, BOARD_TEST_TIMEOUT_MS);

  it('sends the selected cell with Index all', async () => {
    const fetchMock = installFetch([
      makeRequest({ id: 'f', title: 'Cell final', state: 'finalize', cellId: 'c1', digest: 'Keep' }),
    ]);

    render(<Board cellId="c1" onOpen={() => {}} onError={() => {}} />);
    await screen.findByText('Cell final', undefined, { timeout: ASYNC_TIMEOUT_MS });
    const button = within(screen.getByTestId('column-finalize')).getByRole('button', {
      name: 'Index all finalize requests',
    });
    fireEvent.click(button);
    fireEvent.click(button);

    await waitFor(() => {
      const call = fetchMock.mock.calls.find(([url]) => String(url).endsWith('/index-all'));
      expect(call).toBeTruthy();
      expect(parseBody(call?.[1])).toEqual({ cellId: 'c1' });
    }, { timeout: ASYNC_TIMEOUT_MS });
  }, BOARD_TEST_TIMEOUT_MS);

  it('sends an empty body with Index all for all cells', async () => {
    const fetchMock = installFetch([
      makeRequest({ id: 'f', title: 'Cell final', state: 'finalize', cellId: 'c1', digest: 'Keep' }),
    ]);

    render(<Board cellId={null} onOpen={() => {}} onError={() => {}} />);
    await screen.findByText('Cell final');
    const button = within(screen.getByTestId('column-finalize')).getByRole('button', {
      name: 'Index all finalize requests',
    });
    fireEvent.click(button);
    fireEvent.click(button);

    await waitFor(() => {
      const call = fetchMock.mock.calls.find(([url]) => String(url).endsWith('/index-all'));
      expect(call).toBeTruthy();
      expect(parseBody(call?.[1])).toEqual({});
    });
  });

  it('resets the Index all confirmation after four seconds', async () => {
    installFetch([
      makeRequest({ id: 'f', title: 'Final card', state: 'finalize', digest: 'Keep' }),
    ]);

    render(<Board cellId={null} onOpen={() => {}} onError={() => {}} />);
    await screen.findByText('Final card', undefined, { timeout: ASYNC_TIMEOUT_MS });
    const button = within(screen.getByTestId('column-finalize')).getByRole('button', {
      name: 'Index all finalize requests',
    });

    vi.useFakeTimers();
    try {
      fireEvent.click(button);
      expect(button).toHaveTextContent('Confirm index all?');
      act(() => vi.advanceTimersByTime(4000));
      expect(button).toHaveTextContent('Index all');
    } finally {
      vi.useRealTimers();
    }
  }, BOARD_TEST_TIMEOUT_MS);

  it('disables Index all when Finalize is empty', async () => {
    installFetch([makeRequest({ id: 'a', title: 'Groom this' })]);

    render(<Board cellId={null} onOpen={() => {}} onError={() => {}} />);
    await screen.findByText('Groom this');
    const button = within(screen.getByTestId('column-finalize')).getByRole('button', {
      name: 'Index all finalize requests',
    });
    expect(button).toBeDisabled();
  });

  it('shows skipped requests in the Index all notice', async () => {
    installFetch(
      [makeRequest({ id: 'f', title: 'Final card', state: 'finalize', digest: 'Keep' })],
      () =>
        jsonResponse({
          indexed: 1,
          closed: 1,
          skipped: [{ id: 'other', title: 'Needs digest', reason: 'no_digest' }],
          failed: [],
        }),
    );

    render(<Board cellId={null} onOpen={() => {}} onError={() => {}} />);
    await screen.findByText('Final card');
    const button = within(screen.getByTestId('column-finalize')).getByRole('button', {
      name: 'Index all finalize requests',
    });
    fireEvent.click(button);
    fireEvent.click(button);

    const notice = await within(screen.getByTestId('column-finalize')).findByRole('status');
    expect(notice).toHaveTextContent('1 skipped (no digest)');
    expect(notice).toHaveAttribute('title', expect.stringContaining('Needs digest: no digest'));
  });

  it('shows a busy label while Index all runs', async () => {
    let resolveRequest!: (response: Response) => void;
    const pending = new Promise<Response>((resolve) => {
      resolveRequest = resolve;
    });
    installFetch(
      [makeRequest({ id: 'f', title: 'Final card', state: 'finalize', digest: 'Keep' })],
      () => pending,
    );

    render(<Board cellId={null} onOpen={() => {}} onError={() => {}} />);
    await screen.findByText('Final card', undefined, { timeout: ASYNC_TIMEOUT_MS });
    const button = within(screen.getByTestId('column-finalize')).getByRole('button', {
      name: 'Index all finalize requests',
    });
    fireEvent.click(button);
    fireEvent.click(button);

    expect(await screen.findByText('Indexing…', undefined, { timeout: ASYNC_TIMEOUT_MS })).toBeInTheDocument();
    expect(button).toBeDisabled();

    act(() =>
      resolveRequest(
        jsonResponse({ indexed: 0, closed: 0, skipped: [], failed: [] }),
      ),
    );
    await waitFor(() => expect(button).toHaveTextContent('Index all'), { timeout: ASYNC_TIMEOUT_MS });
  }, BOARD_TEST_TIMEOUT_MS);

  it('surfaces an Index all failure and clears busy', async () => {
    const onError = vi.fn();
    installFetch(
      [makeRequest({ id: 'f', title: 'Final card', state: 'finalize', digest: 'Keep' })],
      () => {
        throw new Error('bulk failed');
      },
    );

    render(<Board cellId={null} onOpen={() => {}} onError={onError} />);
    await screen.findByText('Final card', undefined, { timeout: ASYNC_TIMEOUT_MS });
    const button = within(screen.getByTestId('column-finalize')).getByRole('button', {
      name: 'Index all finalize requests',
    });
    fireEvent.click(button);
    fireEvent.click(button);

    await waitFor(() => expect(onError).toHaveBeenCalledWith('bulk failed'), { timeout: ASYNC_TIMEOUT_MS });
    expect(button).toHaveTextContent('Index all');
    expect(button).toBeEnabled();
  }, BOARD_TEST_TIMEOUT_MS);
});
