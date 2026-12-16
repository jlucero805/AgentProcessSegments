import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { Board } from './Board';
import { fakeDataTransfer, jsonResponse, makeRequest } from './test/fixtures';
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

function readOrder(): Array<string | undefined> {
  return screen
    .getAllByTestId(/^column-(intake|clarify|dispatch|review|merge|finalize)$/)
    .map((element) => element.getAttribute('data-testid')?.replace('column-', ''));
}

function lanesWithDropSide(): HTMLElement[] {
  return screen
    .getAllByTestId(/^column-(intake|clarify|dispatch|review|merge|finalize)$/)
    .filter((element) => element.hasAttribute('data-drop-side'));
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

  it('shows a right-edge insertion cue when a lane is dragged over a later column', async () => {
    installFetch([]);
    window.localStorage.clear();
    render(<Board cellId={null} onOpen={() => {}} onError={() => {}} />);
    await screen.findByTestId('column-intake');
    const transfer = fakeDataTransfer();
    fireEvent.dragStart(screen.getByTestId('column-handle-intake'), { dataTransfer: transfer });
    const target = screen.getByTestId('column-review');

    fireEvent.dragOver(target, { dataTransfer: transfer });

    expect(target).toHaveAttribute('data-drop-side', 'right');
    expect(lanesWithDropSide()).toEqual([target]);
    expect(target.className).toContain('bg-zinc-900/50');
    const cue = target.querySelector('[aria-hidden="true"].pointer-events-none');
    expect(cue).not.toBeNull();
    expect(cue).toHaveClass('bg-sky-400', 'right-0');
    expect(cue).not.toHaveAttribute('data-testid');
    window.localStorage.clear();
  });

  it('shows a left-edge insertion cue when a lane is dragged over an earlier column', async () => {
    installFetch([]);
    window.localStorage.clear();
    render(<Board cellId={null} onOpen={() => {}} onError={() => {}} />);
    await screen.findByTestId('column-intake');
    const transfer = fakeDataTransfer();
    fireEvent.dragStart(screen.getByTestId('column-handle-finalize'), { dataTransfer: transfer });
    const target = screen.getByTestId('column-review');

    fireEvent.dragOver(target, { dataTransfer: transfer });

    expect(target).toHaveAttribute('data-drop-side', 'left');
    expect(lanesWithDropSide()).toEqual([target]);
    expect(target.querySelector('[aria-hidden="true"].pointer-events-none')).toHaveClass('left-0');
    window.localStorage.clear();
  });

  it('moves the lane insertion cue with the hovered column and clears it on drag leave', async () => {
    installFetch([]);
    window.localStorage.clear();
    render(<Board cellId={null} onOpen={() => {}} onError={() => {}} />);
    await screen.findByTestId('column-intake');
    const transfer = fakeDataTransfer();
    fireEvent.dragStart(screen.getByTestId('column-handle-review'), { dataTransfer: transfer });
    const earlier = screen.getByTestId('column-intake');
    const later = screen.getByTestId('column-finalize');

    fireEvent.dragOver(earlier, { dataTransfer: transfer });
    expect(earlier).toHaveAttribute('data-drop-side', 'left');
    fireEvent.dragOver(later, { dataTransfer: transfer });
    expect(earlier).not.toHaveAttribute('data-drop-side');
    expect(later).toHaveAttribute('data-drop-side', 'right');
    expect(lanesWithDropSide()).toEqual([later]);

    fireEvent.dragLeave(later);

    expect(lanesWithDropSide()).toEqual([]);
    expect(later.className).not.toContain('bg-zinc-900/50');
    expect(later.className).not.toContain('border-zinc-700');
    window.localStorage.clear();
  });

  it('shows no insertion cue or highlight while hovering the dragged lane', async () => {
    installFetch([]);
    window.localStorage.clear();
    render(<Board cellId={null} onOpen={() => {}} onError={() => {}} />);
    await screen.findByTestId('column-intake');
    const transfer = fakeDataTransfer();
    const target = screen.getByTestId('column-review');

    fireEvent.dragStart(screen.getByTestId('column-handle-review'), { dataTransfer: transfer });
    fireEvent.dragOver(target, { dataTransfer: transfer });

    expect(lanesWithDropSide()).toEqual([]);
    expect(target).not.toHaveAttribute('data-drop-side');
    expect(target.className).not.toContain('bg-zinc-900/50');
    expect(target.className).not.toContain('border-zinc-700');
    window.localStorage.clear();
  });

  it('clears the lane insertion cue and highlight when a drag ends without a drop', async () => {
    installFetch([]);
    window.localStorage.clear();
    render(<Board cellId={null} onOpen={() => {}} onError={() => {}} />);
    await screen.findByTestId('column-intake');
    const handle = screen.getByTestId('column-handle-intake');
    const transfer = fakeDataTransfer();
    const target = screen.getByTestId('column-review');

    fireEvent.dragStart(handle, { dataTransfer: transfer });
    fireEvent.dragOver(target, { dataTransfer: transfer });
    expect(target).toHaveAttribute('data-drop-side', 'right');
    fireEvent.dragEnd(handle);

    expect(lanesWithDropSide()).toEqual([]);
    expect(target.className).not.toContain('bg-zinc-900/50');
    expect(target.className).not.toContain('border-zinc-700');
    window.localStorage.clear();
  });

  it('keeps card drags on the whole-column highlight without a lane insertion cue', async () => {
    installFetch([makeRequest({ id: 'a', title: 'Drag this card' })]);
    window.localStorage.clear();
    render(<Board cellId={null} onOpen={() => {}} onError={() => {}} />);
    const card = (await screen.findByText('Drag this card')).closest('button');
    expect(card).not.toBeNull();
    const transfer = fakeDataTransfer();
    fireEvent.dragStart(card as HTMLElement, { dataTransfer: transfer });
    const target = screen.getByTestId('column-review');

    fireEvent.dragOver(target, { dataTransfer: transfer });

    expect(lanesWithDropSide()).toEqual([]);
    expect(target).not.toHaveAttribute('data-drop-side');
    expect(target.className).toContain('bg-zinc-900/50');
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
    expect(lanesWithDropSide()).toEqual([]);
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
