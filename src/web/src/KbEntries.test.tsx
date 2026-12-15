import { act, fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { KbEntries } from './KbEntries';
import { jsonResponse } from './test/fixtures';
import type { KbEntry } from './types';

interface DeferredKbRequest {
  url: string;
  signal: AbortSignal | undefined;
  respond: (entries: KbEntry[]) => void;
  fail: (error?: Error) => void;
}

/**
 * Hold every `/api/kb` search until the test settles it, so two in-flight loads
 * can be answered in any order. The embedded KB chat hydrates its snapshot on
 * mount, so that request answers immediately instead of hanging the page.
 */
function installDeferredKb() {
  const pending: DeferredKbRequest[] = [];
  vi.stubGlobal(
    'fetch',
    vi.fn((input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
      const url = String(input);
      if (url.startsWith('/api/kb')) {
        return new Promise<Response>((resolve, reject) => {
          const signal = init?.signal ?? undefined;
          const abort = () => reject(new DOMException('Aborted', 'AbortError'));
          if (signal?.aborted) abort();
          else signal?.addEventListener('abort', abort, { once: true });
          pending.push({
            url,
            signal,
            respond: (entries) => resolve(jsonResponse(entries)),
            fail: (error = new Error('kb request failed')) => reject(error),
          });
        });
      }
      if (url.endsWith('/clarify')) {
        return Promise.resolve(
          jsonResponse({ started: false, active: false, transcript: [] }),
        );
      }
      return Promise.resolve(jsonResponse([]));
    }),
  );
  return { pending };
}

function makeEntry(overrides: Partial<KbEntry> = {}): KbEntry {
  return {
    id: 'kb-1',
    requestId: 'req-1',
    title: 'An entry',
    content: 'entry content',
    createdAt: 1,
    ...overrides,
  };
}

/** Advance the shared fake clock and flush the work the timers release. */
async function advance(ms: number): Promise<void> {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(ms);
  });
}

async function renderKb() {
  const onError = vi.fn();
  const view = render(<KbEntries commands={[]} onError={onError} />);
  // The first paint schedules its load at 0ms; typing would wait 250ms.
  await advance(0);
  await act(async () => {});
  return { ...view, onError };
}

function searchFor(value: string) {
  fireEvent.change(screen.getByPlaceholderText('Search entries...'), {
    target: { value },
  });
}

async function settle(request: DeferredKbRequest, entries: KbEntry[]) {
  await act(async () => {
    request.respond(entries);
  });
}

describe('KbEntries search ordering', () => {
  it('ignores a slower response from a query the operator already left', async () => {
    vi.useFakeTimers();
    const { pending } = installDeferredKb();
    await renderKb();

    await settle(pending.shift()!, [makeEntry({ id: 'initial', title: 'Initial entry' })]);
    expect(screen.getByText('Initial entry')).toBeInTheDocument();

    searchFor('a');
    await advance(250);
    searchFor('ab');
    await advance(250);
    const [stale, newest] = pending.splice(0);
    expect(stale!.url).toContain('q=a');
    expect(newest!.url).toContain('q=ab');

    await settle(newest!, [makeEntry({ id: 'ab', title: 'AB entry' })]);
    expect(screen.getByText('AB entry')).toBeInTheDocument();

    await settle(stale!, [makeEntry({ id: 'a', title: 'A entry' })]);
    expect(screen.getByText('AB entry')).toBeInTheDocument();
    expect(screen.queryByText('A entry')).not.toBeInTheDocument();
  });

  it('stays quiet when an abandoned query fails after the newest one landed', async () => {
    vi.useFakeTimers();
    const { pending } = installDeferredKb();
    const { onError } = await renderKb();

    await settle(pending.shift()!, [makeEntry({ id: 'initial', title: 'Initial entry' })]);
    searchFor('a');
    await advance(250);
    searchFor('ab');
    await advance(250);
    const [stale, newest] = pending.splice(0);

    await settle(newest!, [makeEntry({ id: 'ab', title: 'AB entry' })]);
    await act(async () => {
      stale!.fail();
    });

    expect(onError).not.toHaveBeenCalled();
    expect(screen.getByText('AB entry')).toBeInTheDocument();
  });

  it('surfaces the newest query failure once and clears the spinner', async () => {
    vi.useFakeTimers();
    const { pending } = installDeferredKb();
    const { onError } = await renderKb();

    searchFor('a');
    await advance(250);
    const [initial, newest] = pending.splice(0);

    // The superseded first load lands first: it must not clear the spinner the
    // query the operator is waiting on still owns.
    await settle(initial!, [makeEntry({ id: 'initial', title: 'Initial entry' })]);
    expect(screen.getByText('Loading entries...')).toBeInTheDocument();
    expect(screen.queryByText('Initial entry')).not.toBeInTheDocument();

    await act(async () => {
      newest!.fail(new Error('kb boom'));
    });

    // Dropping stale responses must never swallow the newest search's failure.
    expect(onError).toHaveBeenCalledTimes(1);
    expect(onError).toHaveBeenCalledWith('kb boom');
    expect(screen.queryByText('Loading entries...')).not.toBeInTheDocument();
    expect(screen.queryByText('Initial entry')).not.toBeInTheDocument();
  });

  it('drops a response that lands during the debounce for the next query', async () => {
    vi.useFakeTimers();
    const { pending } = installDeferredKb();
    const { onError } = await renderKb();

    await settle(pending.shift()!, [makeEntry({ id: 'initial', title: 'Initial entry' })]);
    searchFor('a');
    await advance(250);
    expect(pending).toHaveLength(1);

    // The operator has typed past `a`, but its 250ms replacement has not
    // started yet. The old response must not flash into the list.
    searchFor('ab');
    await settle(pending.shift()!, [makeEntry({ id: 'a', title: 'A entry' })]);
    expect(screen.queryByText('A entry')).not.toBeInTheDocument();
    expect(screen.getByText('Initial entry')).toBeInTheDocument();
    expect(onError).not.toHaveBeenCalled();

    await advance(250);
    expect(pending).toHaveLength(1);
    await settle(pending.shift()!, [makeEntry({ id: 'ab', title: 'AB entry' })]);
    expect(screen.getByText('AB entry')).toBeInTheDocument();
  });

  it('keeps the first-load spinner until the newest search lands', async () => {
    vi.useFakeTimers();
    const { pending } = installDeferredKb();
    await renderKb();
    expect(pending).toHaveLength(1);

    searchFor('a');
    await advance(250);
    const [initial, current] = pending.splice(0);

    await settle(initial!, [makeEntry({ id: 'initial', title: 'Initial entry' })]);
    expect(screen.getByText('Loading entries...')).toBeInTheDocument();
    expect(screen.queryByText('Initial entry')).not.toBeInTheDocument();

    await settle(current!, [makeEntry({ id: 'a', title: 'A entry' })]);
    expect(screen.queryByText('Loading entries...')).not.toBeInTheDocument();
    expect(screen.getByText('A entry')).toBeInTheDocument();
  });

  it('does not report a search that fails after the page unmounts', async () => {
    vi.useFakeTimers();
    const { pending } = installDeferredKb();
    const { onError, unmount } = await renderKb();
    expect(pending).toHaveLength(1);

    unmount();
    await act(async () => {
      pending.shift()!.fail();
    });

    expect(onError).not.toHaveBeenCalled();
  });

  it('aborts the previous search when the next query settles the debounce', async () => {
    vi.useFakeTimers();
    const { pending } = installDeferredKb();
    const { onError } = await renderKb();

    await settle(pending.shift()!, [makeEntry({ id: 'initial', title: 'Initial entry' })]);
    searchFor('a');
    await advance(250);
    const stale = pending.shift()!;
    expect(stale.signal).toBeDefined();
    expect(stale.signal!.aborted).toBe(false);

    searchFor('ab');
    await advance(250);
    expect(stale.signal!.aborted).toBe(true);
    const newest = pending.shift()!;
    expect(newest.signal).toBeDefined();
    expect(newest.signal!.aborted).toBe(false);

    // The aborted request rejects with AbortError: stay quiet and keep the
    // last good entries while the newest search is still in flight.
    await act(async () => {});
    expect(onError).not.toHaveBeenCalled();
    expect(screen.getByText('Initial entry')).toBeInTheDocument();

    await settle(newest, [makeEntry({ id: 'ab', title: 'AB entry' })]);
    expect(screen.getByText('AB entry')).toBeInTheDocument();
    expect(onError).not.toHaveBeenCalled();
  });

  it('keeps the first-load spinner when a superseded initial search aborts', async () => {
    vi.useFakeTimers();
    const { pending } = installDeferredKb();
    const { onError } = await renderKb();
    const initial = pending.shift()!;
    expect(initial.signal).toBeDefined();

    searchFor('a');
    await advance(250);
    expect(initial.signal!.aborted).toBe(true);
    await act(async () => {});

    expect(onError).not.toHaveBeenCalled();
    expect(screen.getByText('Loading entries...')).toBeInTheDocument();
    await settle(pending.shift()!, [makeEntry({ id: 'a', title: 'A entry' })]);
    expect(screen.queryByText('Loading entries...')).not.toBeInTheDocument();
    expect(screen.getByText('A entry')).toBeInTheDocument();
  });

  it('aborts the active search on unmount without reporting an error', async () => {
    vi.useFakeTimers();
    const { pending } = installDeferredKb();
    const { onError, unmount } = await renderKb();
    const active = pending.shift()!;
    expect(active.signal).toBeDefined();
    expect(active.signal!.aborted).toBe(false);

    unmount();
    expect(active.signal!.aborted).toBe(true);
    await act(async () => {});

    expect(onError).not.toHaveBeenCalled();
  });

  it('waits out the debounce and searches once for the settled query', async () => {
    vi.useFakeTimers();
    const { pending } = installDeferredKb();
    await renderKb();
    await settle(pending.shift()!, [makeEntry({ title: 'Initial entry' })]);

    searchFor('a');
    await advance(200);
    expect(pending).toHaveLength(0);

    searchFor('ab');
    await advance(200);
    expect(pending).toHaveLength(0);

    await advance(50);
    expect(pending).toHaveLength(1);
    expect(pending[0]!.url).toContain('q=ab');
    await settle(pending.shift()!, []);
  });
});
