import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type DragEvent,
  type KeyboardEvent,
} from 'react';
import { api, describeError } from './api';
import {
  AGENT_BADGE,
  COLUMNS,
  COLUMN_LABELS,
  COLUMN_STATE,
  columnOf,
  timeAgo,
  type Column,
  type IndexAllResult,
  type IndexAllSkipReason,
  type Request,
} from './types';
import { Spinner, cn } from './ui';

interface BoardProps {
  cellId: string | null;
  onOpen: (id: string) => void;
  onError: (message: string) => void;
}

const QUERIES: Record<Column, Record<string, string>> = {
  intake: { view: 'intake' },
  clarify: { state: 'clarify' },
  dispatch: { state: 'dispatch' },
  review: { state: 'review' },
  merge: { state: 'merge' },
  finalize: { state: 'finalize' },
};

const COLUMN_ORDER_KEY = 'aps-board-column-order:v1';
// A drag must carry data or Firefox cancels it, but the payload can come from any app
// and be forged by any script, so a drop is honoured only when this board also recorded
// the matching `dragstart`. The types below are the cargo, not the proof.
const COLUMN_DRAG_TYPE = 'application/x-aps-column';
const CARD_DRAG_TYPE = 'application/x-aps-request';

function isColumn(value: string): value is Column {
  return (COLUMNS as readonly string[]).includes(value);
}

// Mirror `reorderColumn`: a rightward drop lands after its target and a leftward drop
// lands before it, so the hover cue must show that same edge.
function columnDropSide(order: Column[], from: Column, to: Column): 'left' | 'right' | null {
  if (from === to) return null;
  const fromIndex = order.indexOf(from);
  const target = order.indexOf(to);
  if (fromIndex === -1 || target === -1) return null;
  return fromIndex < target ? 'right' : 'left';
}

function readColumnOrder(): Column[] {
  try {
    const raw = window.localStorage.getItem(COLUMN_ORDER_KEY);
    if (raw === null) return [...COLUMNS];
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed) || parsed.length !== COLUMNS.length) return [...COLUMNS];
    const seen = new Set<string>();
    for (const value of parsed) {
      if (typeof value !== 'string' || !isColumn(value)) {
        return [...COLUMNS];
      }
      seen.add(value);
    }
    return seen.size === COLUMNS.length ? (parsed as Column[]) : [...COLUMNS];
  } catch {
    return [...COLUMNS];
  }
}

function writeColumnOrder(order: Column[]): void {
  try {
    window.localStorage.setItem(COLUMN_ORDER_KEY, JSON.stringify(order));
  } catch {
    // Storage can be unavailable; the order still applies for this mount.
  }
}

const INDEX_ALL_SKIP_LABELS: Record<IndexAllSkipReason, string> = {
  not_finalize: 'no longer in Finalize',
  working: 'still working',
  no_digest: 'no digest',
};

function describeIndexAll(result: IndexAllResult): { text: string; detail: string } {
  const parts = [`Indexed ${result.indexed}`, `closed ${result.closed}`];
  if (result.skipped.length > 0) {
    const reasons = [...new Set(result.skipped.map((item) => INDEX_ALL_SKIP_LABELS[item.reason]))];
    parts.push(`${result.skipped.length} skipped (${reasons.join(', ')})`);
  }
  if (result.failed.length > 0) parts.push(`${result.failed.length} failed`);

  const detail = [
    ...result.skipped.map((item) => `${item.title}: ${INDEX_ALL_SKIP_LABELS[item.reason]}`),
    ...result.failed.map((item) => `${item.title}: ${item.message}`),
  ].join('\n');

  return { text: parts.join(' · '), detail };
}

/**
 * The request board. Columns map to workflow segments; cards move forward one
 * step at a time. Anything more involved belongs in the detail drawer.
 */
export function Board({ cellId, onOpen, onError }: BoardProps) {
  const [requests, setRequests] = useState<Map<string, Request>>(new Map());
  const [loading, setLoading] = useState(true);
  const [dragging, setDragging] = useState<string | null>(null);
  const [columnOrder, setColumnOrder] = useState<Column[]>(readColumnOrder);
  const [orderNotice, setOrderNotice] = useState('');
  const [draggingColumn, setDraggingColumn] = useState<Column | null>(null);
  const [over, setOver] = useState<Column | null>(null);
  const [indexAllPending, setIndexAllPending] = useState(false);
  const [indexAllBusy, setIndexAllBusy] = useState(false);
  const [indexAllNotice, setIndexAllNotice] = useState<{
    text: string;
    detail: string;
  } | null>(null);
  // The cell whose index-all confirmation the state above belongs to. A
  // different cell is a different batch, so the notices reset before render.
  const [noticeCellId, setNoticeCellId] = useState(cellId);
  if (noticeCellId !== cellId) {
    setNoticeCellId(cellId);
    setIndexAllPending(false);
    setIndexAllNotice(null);
  }
  const dragRef = useRef<{ id: string } | null>(null);

  const load = useCallback(async () => {
    try {
      const lists = await Promise.all(COLUMNS.map((column) => api.getRequests(QUERIES[column])));
      const next = new Map<string, Request>();
      for (const list of lists) for (const request of list) next.set(request.id, request);
      setRequests(next);
      // A reload can retire the card mid-drag (the working poll sees a lane change) and
      // then no `dragend` arrives. Forget the drag so its id cannot outlive the card.
      if (dragRef.current !== null && !next.has(dragRef.current.id)) {
        dragRef.current = null;
        setDragging(null);
      }
    } catch (error) {
      onError(describeError(error));
    } finally {
      setLoading(false);
    }
  }, [onError]);

  useEffect(() => {
    void (async () => {
      await load();
    })();
  }, [load]);

  useEffect(() => {
    if (!indexAllPending) return;
    const timer = window.setTimeout(() => setIndexAllPending(false), 4000);
    return () => window.clearTimeout(timer);
  }, [indexAllPending]);

  async function runIndexAll() {
    setIndexAllPending(false);
    setIndexAllBusy(true);
    setIndexAllNotice(null);
    try {
      const result = await api.indexAll(cellId ?? undefined);
      setIndexAllNotice(describeIndexAll(result));
      if (result.failed.length > 0) {
        onError(result.failed.map((item) => `${item.title}: ${item.message}`).join('; '));
      }
      await load();
    } catch (error) {
      onError(describeError(error));
    } finally {
      setIndexAllBusy(false);
    }
  }

  // While an agent is working, refresh so its status and state stay current.
  const anyWorking = useMemo(
    () => [...requests.values()].some((request) => request.agentStatus === 'working'),
    [requests],
  );
  useEffect(() => {
    if (!anyWorking) return;
    const timer = window.setInterval(() => void load(), 5000);
    return () => window.clearInterval(timer);
  }, [anyWorking, load]);

  const visible = useMemo(() => {
    const all = [...requests.values()];
    const filtered = cellId ? all.filter((request) => request.cellId === cellId) : all;
    return filtered.sort((a, b) => b.updatedAt - a.updatedAt);
  }, [requests, cellId]);

  const byColumn = useCallback(
    (column: Column) => visible.filter((request) => columnOf(request) === column),
    [visible],
  );

  const move = useCallback(
    async (id: string, target: Column) => {
      const request = requests.get(id);
      if (!request) return;
      if (columnOf(request) === target) return;

      const targetState = COLUMN_STATE[target];
      if (targetState === null) {
        // Intake is the not-yet-started view over clarify.
        if (request.state !== 'clarify') {
          onError('Only a Plan request can move back to Requests.');
          return;
        }
        try {
          await api.moveRequest(id, 'clarify', false);
          await load();
        } catch (error) {
          onError(describeError(error));
          await load();
        }
        return;
      }

      const clarifyStarted = target === 'clarify' ? true : undefined;
      try {
        await api.moveRequest(id, targetState, clarifyStarted);
        await load();
      } catch (error) {
        onError(describeError(error));
        await load();
      }
    },
    [requests, load, onError],
  );

  function reorderColumn(from: Column, to: Column): void {
    if (from === to) return;
    setColumnOrder((current) => {
      // A stale source must not be inserted a second time.
      if (!current.includes(from)) return current;
      // Index the target in the full order: once `from` is removed, this index lands the
      // lane after the target when moving right and before it when moving left.
      const target = current.indexOf(to);
      // A stale target must not splice the source at -1.
      if (target === -1) return current;
      const next = current.filter((column) => column !== from);
      next.splice(target, 0, from);
      writeColumnOrder(next);
      return next;
    });
  }

  // Keyboard moves are index-based and need the resulting position for the announcement,
  // so they keep their own helper; a drop is addressed by the target lane instead.
  function moveColumnBy(column: Column, offset: -1 | 1): number | null {
    const index = columnOrder.indexOf(column);
    const target = index + offset;
    if (index === -1 || target < 0 || target >= columnOrder.length) return null;
    const next = [...columnOrder];
    next.splice(index, 1);
    next.splice(target, 0, column);
    setColumnOrder(next);
    writeColumnOrder(next);
    return target;
  }

  function onColumnKeyDown(event: KeyboardEvent<HTMLButtonElement>, column: Column): void {
    if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return;
    if (event.altKey || event.ctrlKey || event.metaKey) return;
    event.preventDefault();
    const offset = event.key === 'ArrowLeft' ? -1 : 1;
    const position = moveColumnBy(column, offset);
    const label = COLUMN_LABELS[column];
    if (position === null) {
      setOrderNotice(`${label} is already the ${offset < 0 ? 'first' : 'last'} column.`);
      return;
    }
    setOrderNotice(`Moved ${label} to position ${position + 1} of ${columnOrder.length}.`);
  }

  function clearColumnDrag() {
    setDraggingColumn(null);
    setOver(null);
  }

  function drop(event: DragEvent<HTMLDivElement>, column: Column): void {
    // Only a drag this board started may change it. An external drag keeps the browser's
    // own drop behaviour: no preventDefault, no lane highlight, no request moved.
    if (draggingColumn !== null) {
      const movedColumn = event.dataTransfer.getData(COLUMN_DRAG_TYPE);
      if (movedColumn !== '') {
        event.preventDefault();
        event.stopPropagation();
        clearColumnDrag();
        if (!isColumn(movedColumn)) return;
        reorderColumn(movedColumn, column);
        return;
      }
    }
    dropRequest(event, column);
  }

  function startDrag(event: DragEvent<HTMLButtonElement>, request: Request) {
    event.dataTransfer.setData(CARD_DRAG_TYPE, request.id);
    event.dataTransfer.effectAllowed = 'move';
    dragRef.current = { id: request.id };
    setDragging(request.id);
  }

  function endDrag() {
    setDragging(null);
    setOver(null);
    dragRef.current = null;
  }

  function dropRequest(event: DragEvent<HTMLDivElement>, column: Column) {
    // The ref, not the payload, decides: a foreign drag can carry a visible request id on
    // `text/plain` or a forged custom type, and only a card drag sets this ref.
    const id = dragRef.current?.id;
    if (id === undefined) return;
    event.preventDefault();
    event.stopPropagation();
    endDrag();
    void move(id, column);
  }

  if (loading) {
    return (
      <div className="flex h-full items-center justify-center gap-2 text-sm text-zinc-500">
        <Spinner /> Loading the floor...
      </div>
    );
  }

  return (
    <div className="flex h-full snap-x snap-mandatory gap-3 overflow-x-auto p-3 md:grid md:grid-cols-6 md:gap-3 md:overflow-visible md:p-4">
      <p role="status" aria-live="polite" className="sr-only">
        {orderNotice}
      </p>
      {columnOrder.map((column) => {
        const cards = byColumn(column);
        const dropSide =
          draggingColumn !== null && over === column
            ? columnDropSide(columnOrder, draggingColumn, column)
            : null;
        const highlighted = over === column && (dragging !== null || dropSide !== null);
        return (
          <div
            key={column}
            data-testid={`column-${column}`}
            data-drop-side={dropSide ?? undefined}
            onDragOver={(event) => {
              // A foreign drag gets no drop affordance and keeps its default handling.
              if (dragging === null && draggingColumn === null) return;
              event.preventDefault();
              event.dataTransfer.dropEffect = 'move';
              setOver(column);
            }}
            onDragLeave={() => setOver((current) => (current === column ? null : current))}
            onDrop={(event) => drop(event, column)}
            className={cn(
              'relative flex min-h-0 min-w-[85vw] snap-start flex-col rounded-xl border border-transparent bg-zinc-900/20 p-2 transition-colors md:min-w-0',
              highlighted && 'border-zinc-700 bg-zinc-900/50',
              draggingColumn !== null && 'border-dashed border-zinc-600',
            )}
          >
            {dropSide !== null ? (
              <span
                aria-hidden="true"
                className={cn(
                  'pointer-events-none absolute inset-y-2 z-10 w-1 rounded-full bg-sky-400',
                  dropSide === 'left' ? 'left-0' : 'right-0',
                )}
              />
            ) : null}
            <header className="flex flex-wrap items-center justify-between gap-1 px-1 pb-2 pt-1">
              <div className="flex min-w-0 flex-wrap items-center gap-1.5">
                <button
                  type="button"
                  draggable
                  data-testid={`column-handle-${column}`}
                  title="Drag to reorder columns"
                  aria-label={`${COLUMN_LABELS[column]} column. Use the Left and Right arrow keys to reorder.`}
                  aria-keyshortcuts="ArrowLeft ArrowRight"
                  onKeyDown={(event) => onColumnKeyDown(event, column)}
                  onDragStart={(event) => {
                    event.stopPropagation();
                    setDraggingColumn(column);
                    event.dataTransfer.effectAllowed = 'move';
                    event.dataTransfer.setData('application/x-aps-column', column);
                  }}
                  onDragEnd={clearColumnDrag}
                  className="cursor-grab text-[11px] font-semibold uppercase tracking-widest text-zinc-500 hover:text-zinc-300"
                >
                  {COLUMN_LABELS[column]}
                </button>
                {column === 'finalize' ? (
                  <button
                    type="button"
                    aria-label={
                      indexAllPending ? 'Confirm index all' : 'Index all finalize requests'
                    }
                    title={
                      cards.length === 0
                        ? 'No requests in Finalize'
                        : indexAllPending
                          ? 'Click again within 4 seconds to index and close every ready request'
                          : `Index and close ${cards.length} request${cards.length === 1 ? '' : 's'} in Finalize`
                    }
                    disabled={cards.length === 0 || indexAllBusy}
                    onClick={() => {
                      if (indexAllBusy || cards.length === 0) return;
                      if (indexAllPending) void runIndexAll();
                      else setIndexAllPending(true);
                    }}
                    className="rounded-md bg-white px-1.5 py-0.5 text-[10px] font-semibold text-zinc-950 transition-colors hover:bg-zinc-200 disabled:cursor-not-allowed disabled:opacity-40"
                  >
                    {indexAllBusy
                      ? 'Indexing…'
                      : indexAllPending
                        ? 'Confirm index all?'
                        : 'Index all'}
                  </button>
                ) : null}
              </div>
              <span className="text-[11px] tabular-nums text-zinc-600">{cards.length}</span>
            </header>
            {column === 'finalize' && indexAllNotice ? (
              <p
                role="status"
                aria-live="polite"
                title={indexAllNotice.detail || undefined}
                className="px-1 pb-2 text-[10px] leading-snug text-zinc-400"
              >
                {indexAllNotice.text}
              </p>
            ) : null}
            <div className="flex min-h-0 flex-1 flex-col gap-2 overflow-y-auto pr-0.5">
              {cards.length === 0 ? (
                <p className="py-6 text-center text-[11px] text-zinc-700">empty</p>
              ) : (
                cards.map((request) => (
                  <button
                    key={request.id}
                    type="button"
                    data-testid="request-card"
                    data-request-id={request.id}
                    draggable
                    onDragStart={(event) => startDrag(event, request)}
                    onDragEnd={endDrag}
                    onClick={() => onOpen(request.id)}
                    className={cn(
                      'cursor-grab rounded-lg border border-zinc-800 bg-zinc-900/70 p-2.5 text-left transition-colors hover:border-zinc-700 hover:bg-zinc-800/70',
                      dragging === request.id && 'opacity-50',
                    )}
                  >
                    <div className="flex items-start justify-between gap-2">
                      <p className="line-clamp-2 text-sm leading-snug text-zinc-200">
                        {request.title}
                      </p>
                      {request.unchecked ? (
                        <span
                          className="mt-1 h-1.5 w-1.5 shrink-0 rounded-full bg-amber-400"
                          title="The agent finished; open the request"
                        />
                      ) : null}
                    </div>
                    <div className="mt-2 flex items-center justify-between text-[10px]">
                      <span className={AGENT_BADGE[request.agentStatus].className}>
                        {AGENT_BADGE[request.agentStatus].label}
                      </span>
                      <span className="text-zinc-600">{timeAgo(request.updatedAt)}</span>
                    </div>
                  </button>
                ))
              )}
            </div>
          </div>
        );
      })}
    </div>
  );
}
