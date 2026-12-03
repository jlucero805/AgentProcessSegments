import { lazy, Suspense, useCallback, useEffect, useRef, useState, type ReactNode } from 'react';
import { Board } from './Board';
import { BudgetBanner } from './BudgetBanner';
import { CellBar } from './CellBar';
import { CellModal } from './CellModal';
import { ConfigPage } from './ConfigPage';
import { CreateModal } from './CreateModal';
import { HelpPanel } from './HelpPanel';
import { KbEntries } from './KbEntries';
import { Login, type LoginReason } from './Login';
import { MasterDetail } from './MasterDetail';
import { RequestDetail } from './RequestDetail';
import {
  DEFAULT_RANGE,
  DEFAULT_SCORECARDS_VIEW,
  parseScorecardPeriod,
  parseScorecardView,
  writeScorecardPeriod,
  writeScorecardView,
  type ScorecardPeriodSelection,
  type ScorecardsView,
} from './ScorecardPeriod';
import { ScorecardsPage } from './ScorecardsPage';
import { SkillsPage } from './SkillsPage';
import { UsagePage } from './UsagePage';
import { api, subscribeAuthFailure } from './api';
import { GETTING_STARTED_HELP, REPO_URL } from './links';
import { mergeSlashCommands } from './slash';
import { readTerminalLayout, updateTerminalLayout } from './terminalLayout';
import { terminalBadge } from './terminalSessions';
import type { CellDetail, CommandInfo, TerminalStatus, UsageSegment } from './types';
import { USAGE_SEGMENTS } from './types';
import { Button, Card, cn } from './ui';
import { useBudgets } from './useBudgets';
import { useCells } from './useCells';

type Page = 'board' | 'kb' | 'skills' | 'usage' | 'scorecards' | 'config';

const loadTerminalModule = () => import('./TerminalPanel');
const TerminalPanel = lazy(() =>
  loadTerminalModule().then((module) => ({ default: module.TerminalPanel })),
);
const TerminalUnavailable = lazy(() =>
  loadTerminalModule().then((module) => ({ default: module.TerminalUnavailable })),
);

function readRoute(): {
  page: Page;
  cellId: string | null;
  detailId: string | null;
  masterOpen: boolean;
  helpSlug: string | null;
  helpAnchor: string | null;
  scorecardPeriod: ScorecardPeriodSelection;
  scorecardView: ScorecardsView;
  usageSegment: UsageSegment | null;
  usageModel: string | null;
} {
  if (typeof window === 'undefined') {
    return {
      page: 'board',
      cellId: null,
      detailId: null,
      masterOpen: false,
      helpSlug: null,
      helpAnchor: null,
      scorecardPeriod: { range: DEFAULT_RANGE },
      scorecardView: DEFAULT_SCORECARDS_VIEW,
      usageSegment: null,
      usageModel: null,
    };
  }
  const params = new URLSearchParams(window.location.search);
  const raw = params.get('page');
  const page: Page =
    raw === 'kb' ||
    raw === 'skills' ||
    raw === 'usage' ||
    raw === 'scorecards' ||
    raw === 'config'
      ? raw
      : 'board';
  const cellId = params.get('cell');
  // A segment only means something inside one cell's usage view.
  const rawSegment = params.get('segment');
  const usageSegment: UsageSegment | null =
    page === 'usage' &&
    cellId !== null &&
    rawSegment !== null &&
    (USAGE_SEGMENTS as readonly string[]).includes(rawSegment)
      ? (rawSegment as UsageSegment)
      : null;
  // A model scope is global, so it can apply with or without a focused cell.
  // `has` keeps an empty value: `?model=` is the unknown-model bucket.
  const rawModel = params.get('model');
  const usageModel: string | null =
    page === 'usage' && rawModel !== null ? rawModel : null;
  // Only a real cell owns a master; the "all cells" filter cannot open one.
  const masterOpen = params.get('master') === '1' && cellId !== null;
  const helpSlug = params.get('help') || null;
  const hash = window.location.hash.replace(/^#/, '');
  return {
    page,
    cellId,
    detailId: masterOpen ? null : params.get('request'),
    masterOpen,
    helpSlug,
    helpAnchor: helpSlug && hash ? hash : null,
    scorecardPeriod:
      page === 'scorecards' ? parseScorecardPeriod(params) : { range: DEFAULT_RANGE },
    scorecardView:
      page === 'scorecards' ? parseScorecardView(params) : DEFAULT_SCORECARDS_VIEW,
    usageSegment,
    usageModel,
  };
}

function NavButton({
  active,
  onClick,
  children,
  testId,
}: {
  active: boolean;
  onClick: () => void;
  children: ReactNode;
  testId?: string;
}) {
  return (
    <button
      type="button"
      data-testid={testId}
      onClick={onClick}
      className={cn(
        'w-full rounded-md px-2 py-1.5 text-left text-sm transition-colors',
        active ? 'bg-zinc-800 text-zinc-100' : 'text-zinc-400 hover:bg-zinc-900 hover:text-zinc-200',
      )}
    >
      {children}
    </button>
  );
}

function OperatorShell({ onLogout }: { onLogout: () => void }) {
  const [initialRoute] = useState(readRoute);
  const [page, setPage] = useState<Page>(initialRoute.page);
  const [cellId, setCellId] = useState<string | null>(initialRoute.cellId);
  // The feed loads asynchronously; this ref lets the guard read the current
  // selection without re-running on every cell change.
  const cellIdRef = useRef<string | null>(initialRoute.cellId);
  const [detailId, setDetailId] = useState<string | null>(initialRoute.detailId);
  const [masterOpen, setMasterOpen] = useState(initialRoute.masterOpen);
  const [helpSlug, setHelpSlug] = useState<string | null>(initialRoute.helpSlug);
  const [helpAnchor, setHelpAnchor] = useState<string | null>(initialRoute.helpAnchor);
  const [scorecardPeriod, setScorecardPeriod] = useState(initialRoute.scorecardPeriod);
  const [scorecardView, setScorecardView] = useState(initialRoute.scorecardView);
  const [usageSegment, setUsageSegment] = useState<UsageSegment | null>(
    initialRoute.usageSegment,
  );
  const [usageModel, setUsageModel] = useState<string | null>(initialRoute.usageModel);
  // The Usage page reloads its current scope in place when the drawer closes;
  // a route-keyed remount would discard its range selection.
  const [usageRefreshToken, setUsageRefreshToken] = useState(0);
  const previousDrawerRoute = useRef({
    page: initialRoute.page,
    detailId: initialRoute.detailId,
  });
  // Remount the page with the route's values after a history move; user changes
  // update its local state directly and must not remount.
  const [scorecardRouteRevision, setScorecardRouteRevision] = useState(0);
  const previousScorecardRoute = useRef({
    page: initialRoute.page,
    period: initialRoute.scorecardPeriod,
    view: initialRoute.scorecardView,
  });
  const skipScorecardPush = useRef(false);
  const [cellModalOpen, setCellModalOpen] = useState(false);
  const [editingCell, setEditingCell] = useState<CellDetail | null>(null);
  const [terminalStatus, setTerminalStatus] = useState<TerminalStatus | null>(null);
  // A reload restores an open panel; only then should an unavailable backend show
  // an explanatory state instead of looking like the panel vanished.
  const [terminalRestoredOpen] = useState(() => readTerminalLayout().open);
  const [terminalOpen, setTerminalOpen] = useState(() => readTerminalLayout().open);
  const [terminalMaximized, setTerminalMaximized] = useState(false);
  const [createOpen, setCreateOpen] = useState(false);
  const [commands, setCommands] = useState<CommandInfo[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [boardKey, setBoardKey] = useState(0);
  const [navOpen, setNavOpen] = useState(false);
  const helpButtonRef = useRef<HTMLButtonElement | null>(null);
  const helpWasOpen = useRef(false);
  const budgetFeed = useBudgets(setError);
  const cellsFeed = useCells(setError);
  const terminalAvailable = terminalStatus?.available ?? false;
  const terminalDisabled = terminalStatus?.unavailableReason === 'disabled';
  const showTerminalUnavailable =
    terminalRestoredOpen &&
    terminalOpen &&
    terminalStatus !== null &&
    !terminalStatus.available &&
    !terminalDisabled;
  const terminalBadgeState = terminalBadge(terminalStatus ?? {});

  const selectCell = useCallback((id: string | null) => {
    cellIdRef.current = id;
    setCellId(id);
    // The segment scope is per cell; changing the cell always clears it.
    setUsageSegment(null);
    if (!id) setMasterOpen(false);
    setNavOpen(false);
  }, []);

  const openRequest = useCallback((id: string) => {
    setMasterOpen(false);
    setDetailId(id);
    setNavOpen(false);
  }, []);

  // Closing the drawer while Usage stays visible refreshes the breakdown in
  // place. A route change closes it too, but the page remount loads fresh.
  useEffect(() => {
    const previous = previousDrawerRoute.current;
    previousDrawerRoute.current = { page, detailId };
    if (
      previous.page === 'usage' &&
      page === 'usage' &&
      previous.detailId !== null &&
      detailId === null
    ) {
      setUsageRefreshToken((token) => token + 1);
    }
  }, [detailId, page]);

  useEffect(() => {
    cellIdRef.current = cellId;
  }, [cellId]);

  // A cell deleted elsewhere or a stale ?cell= link must not leave the sidebar,
  // Scorecards, or the master drawer pointed at a missing id.
  useEffect(() => {
    if (!cellsFeed.loaded) return;
    const selected = cellIdRef.current;
    if (!selected || cellsFeed.cells.some((cell) => cell.id === selected)) return;
    void (async () => {
      await Promise.resolve();
      selectCell(null);
    })();
  }, [cellsFeed.cells, cellsFeed.loaded, selectCell]);

  useEffect(() => {
    Promise.all([api.getCommands(), api.getSkills()])
      .then(([commandList, skillList]) => setCommands(mergeSlashCommands(commandList, skillList)))
      .catch(() => {});
  }, []);

  const refreshTerminalStatus = useCallback(async () => {
    try {
      setTerminalStatus(await api.getTerminalStatus());
    } catch {
      // Keep the last known availability: a transient brain hiccup must not
      // unmount an open panel or hide a working Terminal action.
    }
  }, []);

  useEffect(() => {
    let mounted = true;
    const load = async () => {
      try {
        const status = await api.getTerminalStatus();
        if (mounted) setTerminalStatus(status);
      } catch {
        // Leave availability unchanged on a failed poll.
      }
    };
    void load();
    const timer = window.setInterval(() => void load(), 15_000);
    return () => {
      mounted = false;
      window.clearInterval(timer);
    };
  }, []);

  useEffect(() => {
    updateTerminalLayout({ open: terminalOpen });
  }, [terminalOpen]);

  const refreshBoard = useCallback(() => setBoardKey((key) => key + 1), []);

  // Keep the current page, floor, request, docs page, and open overlay in the URL
  // so a reload (or a phone switching apps) comes back to the same place.
  useEffect(() => {
    // Merge this shell's route keys into the current query so page-owned state
    // (for example the Scorecards period and layout) and unknown parameters
    // survive navigation and reloads.
    const params = new URLSearchParams(window.location.search);
    const setOrDelete = (key: string, value: string | null) => {
      if (value) params.set(key, value);
      else params.delete(key);
    };
    setOrDelete('page', page === 'board' ? null : page);
    setOrDelete('cell', cellId);
    setOrDelete('request', detailId);
    setOrDelete('master', masterOpen ? '1' : null);
    setOrDelete('help', helpSlug);
    setOrDelete(
      'segment',
      page === 'usage' && cellId !== null && usageSegment !== null ? usageSegment : null,
    );
    // The empty string is a real scope (the unknown-model bucket), so it must
    // not go through the truthy setOrDelete helper.
    if (page === 'usage' && usageModel !== null) params.set('model', usageModel);
    else params.delete('model');
    if (page === 'scorecards') {
      writeScorecardPeriod(params, scorecardPeriod);
      writeScorecardView(params, scorecardView);
    } else {
      writeScorecardPeriod(params, { range: DEFAULT_RANGE });
      writeScorecardView(params, DEFAULT_SCORECARDS_VIEW);
    }
    const search = params.toString();
    const hash = helpSlug && helpAnchor ? `#${helpAnchor}` : '';
    const url = `${window.location.pathname}${search ? `?${search}` : ''}${hash}`;

    const previous = previousScorecardRoute.current;
    const userChangedScorecardRoute =
      page === 'scorecards' &&
      previous.page === 'scorecards' &&
      (previous.period !== scorecardPeriod || previous.view !== scorecardView);
    previousScorecardRoute.current = {
      page,
      period: scorecardPeriod,
      view: scorecardView,
    };
    const suppressPush = skipScorecardPush.current;
    skipScorecardPush.current = false;

    const current = `${window.location.pathname}${window.location.search}${window.location.hash}`;
    if (url === current) return;
    if (userChangedScorecardRoute && !suppressPush) {
      window.history.pushState(null, '', url);
    } else {
      window.history.replaceState(null, '', url);
    }
  }, [page, cellId, detailId, masterOpen, helpSlug, helpAnchor, scorecardPeriod, scorecardView, usageSegment, usageModel]);

  useEffect(() => {
    const onPopState = () => {
      const route = readRoute();
      skipScorecardPush.current = true;
      setPage(route.page);
      cellIdRef.current = route.cellId;
      setCellId(route.cellId);
      setDetailId(route.detailId);
      setMasterOpen(route.masterOpen);
      setHelpSlug(route.helpSlug);
      setHelpAnchor(route.helpAnchor);
      setScorecardPeriod(route.scorecardPeriod);
      setScorecardView(route.scorecardView);
      setUsageSegment(route.usageSegment);
      setUsageModel(route.usageModel);
      setScorecardRouteRevision((revision) => revision + 1);
      setNavOpen(false);
    };
    window.addEventListener('popstate', onPopState);
    return () => window.removeEventListener('popstate', onPopState);
  }, []);

  // "On this page" links update the hash directly; mirror them into route state
  // so later renders do not drop the anchor.
  useEffect(() => {
    const onHashChange = () => {
      const hash = window.location.hash.replace(/^#/, '');
      setHelpAnchor(hash || null);
    };
    window.addEventListener('hashchange', onHashChange);
    return () => window.removeEventListener('hashchange', onHashChange);
  }, []);

  // Closing the docs returns focus to the button that opened them.
  useEffect(() => {
    if (helpWasOpen.current && !helpSlug) helpButtonRef.current?.focus();
    helpWasOpen.current = helpSlug !== null;
  }, [helpSlug]);

  useEffect(() => {
    if (!navOpen) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setNavOpen(false);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [navOpen]);

  const pushHelpRoute = (next: string, anchor: string | null) => {
    const params = new URLSearchParams(window.location.search);
    params.set('help', next);
    const search = params.toString();
    const hash = anchor ? `#${anchor}` : '';
    window.history.pushState(
      null,
      '',
      `${window.location.pathname}${search ? `?${search}` : ''}${hash}`,
    );
  };

  const go = (next: Page) => {
    setPage(next);
    setDetailId(null);
    setMasterOpen(false);
    setHelpSlug(null);
    setHelpAnchor(null);
    setUsageSegment(null);
    setUsageModel(null);
    setNavOpen(false);
  };

  const openHelp = () => {
    setHelpSlug((current) => current ?? GETTING_STARTED_HELP.slug);
    setHelpAnchor(null);
    setNavOpen(false);
  };

  const openHelpAt = (next: string, anchor?: string) => {
    setHelpSlug(next);
    setHelpAnchor(anchor ?? null);
    setNavOpen(false);
    pushHelpRoute(next, anchor ?? null);
  };

  const selectHelpPage = (next: string, anchor?: string) => {
    const nextAnchor = anchor ?? null;
    if (next === helpSlug && nextAnchor === helpAnchor) return;
    setHelpSlug(next);
    setHelpAnchor(nextAnchor);
    pushHelpRoute(next, nextAnchor);
  };

  const closeHelp = () => {
    setHelpSlug(null);
    setHelpAnchor(null);
  };

  return (
    <div className="flex h-screen overflow-hidden bg-zinc-950 text-zinc-200">
      {navOpen ? (
        <div
          className="fixed inset-0 z-40 bg-black/60 md:hidden"
          aria-hidden="true"
          onClick={() => setNavOpen(false)}
        />
      ) : null}

      <aside
        id="app-sidebar"
        data-testid="sidebar"
        data-open={navOpen}
        className={cn(
          'fixed inset-y-0 left-0 z-50 flex w-64 shrink-0 flex-col gap-4 border-r border-zinc-900 bg-zinc-950 p-3 transition-transform duration-200 md:static md:z-auto md:w-56 md:translate-x-0',
          navOpen ? 'translate-x-0' : '-translate-x-full',
        )}
      >
        <div className="flex items-start justify-between px-2 pt-1">
          <div>
            <h1
              data-testid="brand-title"
              className="text-sm font-semibold tracking-tight text-zinc-100"
            >
              Agent Process Segments
            </h1>
            <p data-testid="brand-tagline" className="text-[11px] text-zinc-600">
              headless agent orchestration
            </p>
          </div>
          <button
            type="button"
            aria-label="Close menu"
            className="rounded-md p-1 text-lg leading-none text-zinc-500 hover:bg-zinc-800 hover:text-zinc-200 md:hidden"
            onClick={() => setNavOpen(false)}
          >
            ×
          </button>
        </div>

        <nav className="space-y-0.5">
          <NavButton active={page === 'board'} onClick={() => go('board')} testId="nav-floor">
            Floor
          </NavButton>
          <NavButton active={page === 'usage'} onClick={() => go('usage')}>
            Usage
          </NavButton>
          <NavButton active={page === 'scorecards'} onClick={() => go('scorecards')}>
            Scorecards
          </NavButton>
          <NavButton active={page === 'kb'} onClick={() => go('kb')}>
            Knowledge base
          </NavButton>
          <NavButton active={page === 'skills'} onClick={() => go('skills')}>
            Skills
          </NavButton>
          <NavButton active={page === 'config'} onClick={() => go('config')} testId="nav-config">
            Config
          </NavButton>
        </nav>

        <div className="border-t border-zinc-900 pt-3">
          <CellBar
            cells={cellsFeed.cells}
            value={cellId}
            onChange={selectCell}
            onCreate={() => {
              setEditingCell(null);
              setCellModalOpen(true);
              setNavOpen(false);
            }}
            onEdit={(cell) => {
              setEditingCell(cellsFeed.cells.find((item) => item.id === cell.id) ?? null);
              setCellModalOpen(true);
              setNavOpen(false);
            }}
            onDeleted={cellsFeed.remove}
            reload={() => {
              // A deleted cell can contribute a pause or alert; refresh both
              // feeds instead of waiting for the next budget poll.
              void cellsFeed.reload();
              void budgetFeed.reload();
            }}
            onError={setError}
          />
        </div>

        <div className="mt-auto space-y-2">
          {terminalAvailable ? (
            <Button
              variant="secondary"
              className="hidden w-full md:inline-flex"
              data-testid="nav-terminal"
              aria-label={terminalBadgeState.description}
              title={terminalBadgeState.description}
              onClick={() => {
                setTerminalOpen(true);
                setTerminalMaximized(false);
                setNavOpen(false);
              }}
            >
              {terminalBadgeState.label}
            </Button>
          ) : null}
          {cellId ? (
            <Button
              variant="secondary"
              className="w-full"
              data-testid="nav-master"
              onClick={() => {
                setDetailId(null);
                setMasterOpen(true);
                setNavOpen(false);
              }}
            >
              Cell master
            </Button>
          ) : null}
          <Button
            variant="primary"
            className="w-full"
            data-testid="new-request"
            onClick={() => {
              setMasterOpen(false);
              setCreateOpen(true);
              setNavOpen(false);
            }}
          >
            + New request
          </Button>
          {error ? (
            <div
              role="alert"
              className="rounded-lg border border-red-900 bg-red-950/50 p-2 text-[11px] leading-snug text-red-300"
            >
              <div className="flex items-start justify-between gap-2">
                <span className="min-w-0 break-words">{error}</span>
                <button
                  type="button"
                  aria-label="Dismiss error"
                  className="shrink-0 text-red-400 hover:text-red-200"
                  onClick={() => setError(null)}
                >
                  ×
                </button>
              </div>
            </div>
          ) : null}
          <hr className="my-2 border-zinc-900" />
          <div className="flex items-center gap-1">
            <button
              ref={helpButtonRef}
              type="button"
              aria-label="Help"
              data-testid="nav-help"
              aria-current={helpSlug ? 'page' : undefined}
              onClick={openHelp}
              className={cn(
                'flex min-w-0 flex-1 items-center gap-2 rounded-md px-2 py-1.5 text-left text-sm transition-colors',
                helpSlug
                  ? 'bg-zinc-800 text-zinc-100'
                  : 'text-zinc-400 hover:bg-zinc-900 hover:text-zinc-200',
              )}
            >
              <svg
                aria-hidden="true"
                viewBox="0 0 16 16"
                className="h-4 w-4 shrink-0"
                fill="none"
                stroke="currentColor"
                strokeWidth="1.4"
              >
                <circle cx="8" cy="8" r="6.25" />
                <path d="M6.1 6.1a1.95 1.95 0 1 1 2.55 1.86c-.4.15-.65.5-.65.93v.38" />
                <path d="M8 12.05h.01" strokeLinecap="round" strokeWidth="1.8" />
              </svg>
              <span>Help</span>
            </button>
            <a
              href={REPO_URL}
              target="_blank"
              rel="noopener noreferrer"
              aria-label="GitHub repository"
              title="GitHub repository"
              onClick={() => setNavOpen(false)}
              className="inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-md text-zinc-400 transition-colors hover:bg-zinc-900 hover:text-zinc-200"
            >
              <svg
                aria-hidden="true"
                viewBox="0 0 16 16"
                className="h-4 w-4 shrink-0"
                fill="currentColor"
              >
                <path d="M8 0C3.58 0 0 3.58 0 8c0 3.54 2.29 6.53 5.47 7.59.4.07.55-.17.55-.38 0-.19-.01-.82-.01-1.49-2.01.37-2.53-.49-2.69-.94-.09-.23-.48-.94-.82-1.13-.28-.15-.68-.52-.01-.53.63-.01 1.08.58 1.23.82.72 1.21 1.87.87 2.33.66.07-.52.28-.87.51-1.07-1.78-.2-3.64-.89-3.64-3.95 0-.87.31-1.59.82-2.15-.08-.2-.36-1.02.08-2.12 0 0 .67-.21 2.2.82.64-.18 1.32-.27 2-.27s1.36.09 2 .27c1.53-1.04 2.2-.82 2.2-.82.44 1.1.16 1.92.08 2.12.51.56.82 1.27.82 2.15 0 3.07-1.87 3.75-3.65 3.95.29.25.54.73.54 1.48 0 1.07-.01 1.93-.01 2.2 0 .21.15.46.55.38A8.01 8.01 0 0 0 16 8c0-4.42-3.58-8-8-8Z" />
              </svg>
            </a>
          </div>
          <Button
            variant="ghost"
            className="w-full justify-start"
            data-testid="nav-logout"
            onClick={onLogout}
          >
            Log out
          </Button>
        </div>
      </aside>

      <main className="flex min-w-0 flex-1 flex-col overflow-hidden">
        <header className="flex items-center gap-3 border-b border-zinc-900 px-3 py-2 md:hidden">
          <button
            type="button"
            aria-label="Open menu"
            aria-expanded={navOpen}
            aria-controls="app-sidebar"
            onClick={() => setNavOpen(true)}
            className="rounded-md p-1.5 text-zinc-300 hover:bg-zinc-800"
          >
            ☰
          </button>
          <span className="text-sm font-semibold text-zinc-100">Agent Process Segments</span>
        </header>

        <BudgetBanner
          budgets={budgetFeed.budgets}
          onAck={(alert) => void budgetFeed.acknowledge(alert)}
          onSnooze={(pause, minutes) =>
            void budgetFeed.snooze({
              scope: pause.scope,
              ...(pause.cellId === null ? {} : { cellId: pause.cellId }),
              minutes,
            })
          }
          onRevoke={(id) => void budgetFeed.revokeOverride(id)}
        />

        <div className="min-h-0 flex-1 overflow-hidden">
          {page === 'board' ? (
            <Board
              key={boardKey}
              cellId={cellId}
              onOpen={openRequest}
              onError={setError}
            />
          ) : null}
          {page === 'kb' ? <KbEntries commands={commands} onError={setError} /> : null}
          {page === 'skills' ? <SkillsPage onError={setError} /> : null}
          {page === 'usage' ? (
            <UsagePage
              onError={setError}
              budgetFeed={budgetFeed}
              cellsFeed={cellsFeed}
              cellId={cellId}
              onSelectCell={selectCell}
              segment={usageSegment}
              onSelectSegment={setUsageSegment}
              model={usageModel}
              onSelectModel={setUsageModel}
              onSelectRequest={openRequest}
              refreshToken={usageRefreshToken}
            />
          ) : null}
          {page === 'scorecards' ? (
            <ScorecardsPage
              key={`${cellId ?? 'all'}:${scorecardRouteRevision}`}
              cellId={cellId}
              onSelectCell={selectCell}
              onError={setError}
              cellsFeed={cellsFeed}
              initialPeriod={scorecardPeriod}
              onPeriodChange={setScorecardPeriod}
              initialView={scorecardView}
              onViewChange={setScorecardView}
            />
          ) : null}
          {page === 'config' ? (
            <ConfigPage
              cells={cellsFeed.cells}
              onCellChanged={cellsFeed.upsert}
              onError={setError}
              budgetFeed={budgetFeed}
              onOpenHelp={openHelpAt}
              onEditCell={(cell) => {
                setEditingCell(cell);
                setCellModalOpen(true);
              }}
            />
          ) : null}
        </div>
      </main>

      {detailId ? (
        <RequestDetail
          id={detailId}
          onClose={() => {
            setDetailId(null);
            refreshBoard();
          }}
          onError={setError}
          onChanged={refreshBoard}
          cellsFeed={cellsFeed}
        />
      ) : null}

      {masterOpen && cellId ? (
        <MasterDetail
          cellId={cellId}
          commands={commands}
          onClose={() => setMasterOpen(false)}
          onConfigure={(cell) => {
            if (!cell) {
              go('config');
              return;
            }
            // Configure from a cell master must open that cell's own policy,
            // not the global template on the Config page.
            setMasterOpen(false);
            setEditingCell(cell);
            setCellModalOpen(true);
          }}
          onError={setError}
          cellsFeed={cellsFeed}
        />
      ) : null}

      <CellModal
        open={cellModalOpen}
        cell={editingCell}
        commands={commands}
        onClose={() => setCellModalOpen(false)}
        onSaved={(cell) => {
          setCellModalOpen(false);
          cellIdRef.current = cell.id;
          setCellId(cell.id);
          cellsFeed.upsert(cell);
          void cellsFeed.reload();
          // A cell save can change its budget or pause policy; refresh the one
          // shared budget feed instead of waiting for the next poll.
          void budgetFeed.reload();
        }}
        onError={setError}
      />

      {helpSlug ? (
        <HelpPanel
          slug={helpSlug}
          anchor={helpAnchor}
          onNavigate={selectHelpPage}
          onClose={closeHelp}
        />
      ) : null}

      {terminalOpen && (terminalAvailable || showTerminalUnavailable) ? (
        <Suspense fallback={null}>
          {terminalAvailable ? (
            <TerminalPanel
              maximized={terminalMaximized}
              status={terminalStatus}
              onToggleMaximize={() => setTerminalMaximized((value) => !value)}
              onClose={() => {
                setTerminalOpen(false);
                setTerminalMaximized(false);
              }}
              onError={setError}
              onSessionsChanged={refreshTerminalStatus}
            />
          ) : (
            <TerminalUnavailable
              reason={terminalStatus?.unavailableReason}
              onClose={() => {
                setTerminalOpen(false);
                setTerminalMaximized(false);
              }}
            />
          )}
        </Suspense>
      ) : null}

      <CreateModal
        open={createOpen}
        onClose={() => setCreateOpen(false)}
        cellId={cellId}
        onError={setError}
        onCreated={(id) => {
          setCreateOpen(false);
          setPage('board');
          setMasterOpen(false);
          setDetailId(id);
          refreshBoard();
        }}
      />
    </div>
  );
}

type AuthState =
  | { phase: 'checking' }
  | { phase: 'authenticated' }
  | { phase: 'unauthenticated'; reason: LoginReason }
  | { phase: 'error' };

function AuthStatusFrame({ children }: { children: ReactNode }) {
  return (
    <div className="flex min-h-screen items-center justify-center bg-zinc-950 px-4 text-zinc-200">
      <Card className="w-full max-w-sm p-5">{children}</Card>
    </div>
  );
}

/**
 * The startup gate. Nothing from the operator shell mounts until the status
 * probe answers true, so the login surface never triggers board, terminal, or
 * docs calls. A lost session reuses the same gate and keeps the URL.
 */
export function App() {
  const [auth, setAuth] = useState<AuthState>({ phase: 'checking' });
  const [checkKey, setCheckKey] = useState(0);
  const authSeq = useRef(0);

  useEffect(() => {
    const seq = ++authSeq.current;
    void api.getAuthStatus().then(
      ({ authenticated }) => {
        if (seq !== authSeq.current) return;
        setAuth(
          authenticated
            ? { phase: 'authenticated' }
            : { phase: 'unauthenticated', reason: 'required' },
        );
      },
      () => {
        if (seq === authSeq.current) setAuth({ phase: 'error' });
      },
    );
    return () => {
      if (authSeq.current === seq) authSeq.current += 1;
    };
  }, [checkKey]);

  const retry = useCallback(() => {
    setAuth({ phase: 'checking' });
    setCheckKey((key) => key + 1);
  }, []);

  useEffect(
    () =>
      subscribeAuthFailure(() => {
        setAuth((current) =>
          current.phase === 'authenticated'
            ? { phase: 'unauthenticated', reason: 'expired' }
            : current,
        );
      }),
    [],
  );

  const logout = useCallback(async () => {
    try {
      await api.logout();
    } catch {
      // The operator asked to sign out; local access still ends if the POST fails.
    }
    // A status probe that started before the logout must not re-authenticate us.
    authSeq.current += 1;
    setAuth({ phase: 'unauthenticated', reason: 'required' });
  }, []);

  if (auth.phase === 'checking') {
    return (
      <AuthStatusFrame>
        <p data-testid="auth-checking" className="text-sm text-zinc-400">
          Checking session…
        </p>
      </AuthStatusFrame>
    );
  }

  if (auth.phase === 'error') {
    return (
      <AuthStatusFrame>
        <div data-testid="auth-unreachable">
          <h1 className="text-base font-semibold tracking-tight text-zinc-100">
            Cannot reach the brain
          </h1>
          <p className="mt-2 text-sm text-zinc-400">
            The auth status check failed. The brain may be restarting.
          </p>
          <Button variant="primary" className="mt-4" onClick={retry}>
            Retry
          </Button>
        </div>
      </AuthStatusFrame>
    );
  }

  if (auth.phase === 'unauthenticated') {
    return (
      <Login
        reason={auth.reason}
        onAuthenticated={() => setAuth({ phase: 'authenticated' })}
      />
    );
  }

  return <OperatorShell onLogout={() => void logout()} />;
}

export default App;
