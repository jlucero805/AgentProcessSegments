import { useCallback, useEffect, useRef, useState } from 'react';
import type { Terminal } from '@xterm/xterm';
import '@xterm/xterm/css/xterm.css';
import { ApiError, api, describeError, isAbortError } from './api';
import { remeasureTerminal, waitForMonoFont } from './fonts';
import { PanelResizeHandle } from './PanelResizeHandle';
import { usePanelSize } from './panelSize';
import {
  reconnectDelay,
  shouldAutoReconnect,
  TERMINAL_INPUT_TOO_LARGE_CODE,
  TERMINAL_INPUT_TOO_LARGE_MESSAGE,
} from './terminalConnection';
import {
  pickTerminalSession,
  readTerminalLayout,
  updateTerminalLayout,
} from './terminalLayout';
import { recordTerminalSize } from './terminalMetrics';
import { createTerminal } from './terminalOptions';
import { sameTerminalSessions, TERMINAL_SYNC_INTERVAL_MS } from './terminalSync';
import type { TerminalSessionInfo, TerminalStatus } from './types';
import { Button, IconButton, cn } from './ui';

interface TerminalPanelProps {
  maximized: boolean;
  status: TerminalStatus | null;
  onToggleMaximize: () => void;
  onClose: () => void;
  onError: (message: string) => void;
  onSessionsChanged?: () => void;
}

type Connection = 'connecting' | 'connected' | 'closed' | 'error' | 'reconnecting';

/** The daemon's error frame for an id that no longer exists. */
const MISSING_SESSION_ERROR = 'terminal session not found';

/** Cross-tab signal: other tabs re-fetch the session list when this value changes. */
export const TERMINAL_SESSIONS_SYNC_KEY = 'aps-terminal-sessions:v1';

let sessionSyncNonce = 0;

/** Best-effort ping; storage can be unavailable, private, or full. */
function announceTerminalSessionsChanged(): void {
  try {
    window.localStorage.setItem(
      TERMINAL_SESSIONS_SYNC_KEY,
      `${Date.now()}-${++sessionSyncNonce}-${Math.random().toString(36).slice(2)}`,
    );
  } catch {
    // Without storage the panel still updates from its own socket and actions.
  }
}

function wsUrl(sessionId: string, cols: number, rows: number, includeSize: boolean): string {
  const protocol = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
  const query = new URLSearchParams({ sessionId });
  if (includeSize) {
    query.set('cols', String(cols));
    query.set('rows', String(rows));
  }
  return `${protocol}//${window.location.host}/ws/terminal?${query.toString()}`;
}

/**
 * A tab is the resize authority only when it is both shown and receiving keyboard
 * focus. Visibility alone is not enough: a tab in an unfocused browser window is
 * still `visible`, and must not claim the shared PTY size from the active window.
 */
function isFocusedWindow(): boolean {
  return document.visibilityState === 'visible' && document.hasFocus();
}

function shortCwd(cwd: string): string {
  const parts = cwd.split('/').filter(Boolean);
  return parts[parts.length - 1] ?? cwd;
}

// The terminal API does not expose the server's MAX_SESSIONS, so mirror it for copy.
const TERMINAL_SESSION_LIMIT = 4;

/**
 * Shown when a restored panel cannot reach a working terminal backend. It stays
 * visible instead of silently disappearing, and never opens a session API call.
 * A disabled terminal is suppressed by the App before this renders.
 */
export function TerminalUnavailable({
  onClose,
  reason,
}: {
  onClose: () => void;
  reason?: TerminalStatus['unavailableReason'];
}) {
  const copy =
    reason === 'daemon-unavailable'
      ? 'Terminal unavailable — the terminal daemon is unreachable or running an incompatible version. Check the agent-process-segments-terminal service, then reopen the terminal.'
      : 'Terminal unavailable — the server has terminals disabled or cannot reach the terminal daemon.';
  return (
    <section
      data-testid="terminal-unavailable"
      className="fixed inset-x-0 bottom-0 z-50 hidden flex-col border-t border-zinc-800 bg-zinc-950 shadow-2xl md:left-56 md:flex"
      aria-label="Terminal unavailable"
    >
      <header className="flex items-center gap-2 border-b border-zinc-800 px-3 py-1.5">
        <span className="text-xs font-semibold uppercase tracking-widest text-zinc-400">
          Terminal unavailable
        </span>
        <span className="min-w-0 flex-1" />
        <IconButton label="Dismiss terminal unavailable" onClick={onClose}>
          ×
        </IconButton>
      </header>
      <p className="px-3 py-4 text-xs text-amber-300">{copy}</p>
    </section>
  );
}

/**
 * A server-owned PTY session. Hiding the panel only detaches; the shell stays in
 * the session strip and can be reattached with its scrollback. Explicit close kills it.
 */
export function TerminalPanel({
  maximized,
  status,
  onToggleMaximize,
  onClose,
  onError,
  onSessionsChanged,
}: TerminalPanelProps) {
  const panelSize = usePanelSize({
    axis: 'y',
    storageKey: 'aps-layout:terminal-height',
    defaultSize: () => Math.round(window.innerHeight * 0.45),
    min: 160,
    max: () => Math.max(220, window.innerHeight - 80),
    invert: true,
  });
  const containerRef = useRef<HTMLDivElement>(null);
  // Read the stored id once, but do not make it live until the session list has
  // confirmed it still exists; otherwise the socket would open against a stale id.
  const [restoreId] = useState<string | null>(() => readTerminalLayout().activeId);
  const [sessions, setSessions] = useState<TerminalSessionInfo[]>([]);
  const [activeId, setActiveId] = useState<string | null>(null);
  const [connection, setConnection] = useState<Connection>('connecting');
  const [reconnectKey, setReconnectKey] = useState(0);
  const [loading, setLoading] = useState(true);
  const [closingExited, setClosingExited] = useState(false);
  const [creating, setCreating] = useState(false);
  const reconnectAttempts = useRef(0);
  const reconnectTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const termRef = useRef<Terminal | null>(null);
  const socketRef = useRef<WebSocket | null>(null);
  const claimRef = useRef<(() => void) | null>(null);
  const hasOutput = useRef(false);
  const persistedActiveId = useRef<string | null | undefined>(undefined);
  // Older list responses lose to a newer request or a local create/close.
  const listSeq = useRef(0);
  const activeListRequest = useRef<AbortController | null>(null);
  const sessionsRef = useRef<TerminalSessionInfo[]>([]);
  const backgroundSync = useRef(false);
  const recoveryAttempted = useRef(false);
  const recoveryPending = useRef(false);
  const closingExitedRef = useRef(false);
  const createPending = useRef(false);
  const mounted = useRef(true);
  const activeIdRef = useRef<string | null>(null);

  const invalidateListRequest = useCallback(() => {
    listSeq.current += 1;
    activeListRequest.current?.abort();
    activeListRequest.current = null;
  }, []);

  useEffect(() => {
    return () => {
      mounted.current = false;
      invalidateListRequest();
    };
  }, [invalidateListRequest]);

  useEffect(() => {
    activeIdRef.current = activeId;
    reconnectAttempts.current = 0;
  }, [activeId]);

  useEffect(() => {
    // Skip the mount value so the restored id is not overwritten with null before
    // ensure answers; persist every later transition, including null.
    if (persistedActiveId.current === undefined) {
      persistedActiveId.current = activeId;
      return;
    }
    if (persistedActiveId.current === activeId) return;
    persistedActiveId.current = activeId;
    updateTerminalLayout({ activeId });
  }, [activeId]);

  const applySessionList = useCallback(
    (list: TerminalSessionInfo[], preferredId?: string | null) => {
      sessionsRef.current = list;
      setSessions(list);
      setActiveId((current) => pickTerminalSession(list, preferredId ?? current));
      onSessionsChanged?.();
    },
    [onSessionsChanged],
  );

  const refreshSessions = useCallback(
    async (preferredId?: string | null): Promise<TerminalSessionInfo[] | null> => {
      const seq = ++listSeq.current;
      activeListRequest.current?.abort();
      const controller = new AbortController();
      activeListRequest.current = controller;
      try {
        const list = await api.getTerminals(controller.signal);
        if (!mounted.current || seq !== listSeq.current || controller.signal.aborted) return null;
        applySessionList(list, preferredId);
        return list;
      } catch (error) {
        if (!mounted.current || seq !== listSeq.current) return null;
        if (controller.signal.aborted || isAbortError(error)) return null;
        onError(describeError(error));
        return null;
      } finally {
        if (activeListRequest.current === controller) activeListRequest.current = null;
      }
    },
    [applySessionList, onError],
  );

  const syncSessions = useCallback(async () => {
    const seq = ++listSeq.current;
    activeListRequest.current?.abort();
    const controller = new AbortController();
    activeListRequest.current = controller;
    try {
      const list = await api.getTerminals(controller.signal);
      if (!mounted.current || seq !== listSeq.current || controller.signal.aborted) return;
      if (sameTerminalSessions(sessionsRef.current, list)) return;
      applySessionList(list);
    } catch (error) {
      if (!mounted.current || seq !== listSeq.current) return;
      if (controller.signal.aborted || isAbortError(error)) return;
      // A sibling tab's announcement or a background poll is advisory. Keep the
      // current strip; the next signal, poll, or reconnect retries.
    } finally {
      if (activeListRequest.current === controller) activeListRequest.current = null;
    }
  }, [applySessionList]);

  // Another tab created or closed a session. Re-fetch rather than trusting the
  // signal, and never delete or attach from this path.
  useEffect(() => {
    const onStorage = (event: StorageEvent): void => {
      if (event.key !== TERMINAL_SESSIONS_SYNC_KEY) return;
      void syncSessions();
    };
    window.addEventListener('storage', onStorage);
    return () => window.removeEventListener('storage', onStorage);
  }, [syncSessions]);

  const pollSessions = useCallback(async () => {
    if (backgroundSync.current) return;
    backgroundSync.current = true;
    try {
      await syncSessions();
    } finally {
      backgroundSync.current = false;
    }
  }, [syncSessions]);

  // The storage ping is immediate but only same-origin and only on create, close,
  // or ensure. A visible poll also catches natural exits, evictions from another
  // client, and tabs that missed the ping. It never creates or kills a shell.
  useEffect(() => {
    if (loading) return;
    const reconcile = (): void => {
      if (document.visibilityState === 'hidden') return;
      void pollSessions();
    };
    const onVisibilityChange = (): void => {
      if (document.visibilityState !== 'hidden') reconcile();
    };
    const timer = window.setInterval(reconcile, TERMINAL_SYNC_INTERVAL_MS);
    document.addEventListener('visibilitychange', onVisibilityChange);
    window.addEventListener('focus', reconcile);
    return () => {
      window.clearInterval(timer);
      document.removeEventListener('visibilitychange', onVisibilityChange);
      window.removeEventListener('focus', reconcile);
    };
  }, [loading, pollSessions]);

  const newTerminal = useCallback(async () => {
    // The initial ensure owns the first shell. Disable + meanwhile, and keep a
    // synchronous guard so two clicks in one render tick cannot both create.
    if (loading || createPending.current) return;
    createPending.current = true;
    setCreating(true);
    try {
      const created = await api.createTerminal();
      if (!mounted.current) return;
      invalidateListRequest();
      // A create can evict exited sessions at the cap. Re-read the list so the
      // strip matches the server instead of keeping tabs the daemon removed.
      const list = await refreshSessions(created.id);
      if (!mounted.current) return;
      if (list) {
        announceTerminalSessionsChanged();
        return;
      }

      // The refresh failed or was superseded after the shell was created. Keep
      // the new tab visible rather than hiding a shell the operator just opened;
      // the next refresh will reconcile any stale exited tabs.
      setSessions((current) => {
        const next = [...current.filter((session) => session.id !== created.id), created];
        sessionsRef.current = next;
        return next;
      });
      setActiveId(created.id);
      onSessionsChanged?.();
      announceTerminalSessionsChanged();
    } catch (error) {
      if (mounted.current) onError(describeError(error));
    } finally {
      createPending.current = false;
      if (mounted.current) setCreating(false);
    }
  }, [invalidateListRequest, loading, onError, onSessionsChanged, refreshSessions]);

  const abandonMissingSession = useCallback(
    (staleId: string, message: string) => {
      invalidateListRequest();
      setSessions((current) => {
        const next = current.filter((session) => session.id !== staleId);
        sessionsRef.current = next;
        return next;
      });
      setActiveId(null);
      updateTerminalLayout({ activeId: null });
      setConnection('error');
      termRef.current?.write(`\r\n\x1b[31m${message}\x1b[0m\r\n`);
      onError(message);
      onSessionsChanged?.();
      announceTerminalSessionsChanged();
    },
    [invalidateListRequest, onError, onSessionsChanged],
  );

  const recoverMissingSession = useCallback(
    async (staleId: string) => {
      try {
        const result = await api.ensureTerminal();
        if (!mounted.current || activeIdRef.current !== staleId) {
          // The panel closed or the user chose another tab while the re-ensure
          // was in flight. Only the tab that created the shell may clean it up.
          if (result.created) {
            void api
              .closeTerminal(result.session.id, { onlyIfUnattached: true })
              .then(() => announceTerminalSessionsChanged())
              .catch(() => {});
          }
          return;
        }
        if (result.session.id === staleId) {
          abandonMissingSession(staleId, MISSING_SESSION_ERROR);
          return;
        }
        invalidateListRequest();
        sessionsRef.current = result.sessions;
        setSessions(result.sessions);
        setActiveId(result.session.id);
        onSessionsChanged?.();
        if (result.created) announceTerminalSessionsChanged();
      } catch (error) {
        if (!mounted.current || activeIdRef.current !== staleId) return;
        abandonMissingSession(staleId, describeError(error));
      } finally {
        recoveryPending.current = false;
      }
    },
    [abandonMissingSession, invalidateListRequest, onSessionsChanged],
  );

  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        // Atomic on the server: a concurrent tab gets the same session instead of
        // spawning a second shell. The response carries the whole list to render.
        const result = await api.ensureTerminal();
        if (cancelled) {
          // The panel closed while the ensure was in flight. Only the tab that
          // created the shell may clean it up, and only if nobody attached first.
          if (result.created) {
            void api
              .closeTerminal(result.session.id, { onlyIfUnattached: true })
              .then(() => announceTerminalSessionsChanged())
              .catch(() => {});
          }
          return;
        }
        invalidateListRequest();
        sessionsRef.current = result.sessions;
        setSessions(result.sessions);
        setActiveId(pickTerminalSession(result.sessions, restoreId));
        onSessionsChanged?.();
        announceTerminalSessionsChanged();
      } catch (error) {
        if (!cancelled) onError(describeError(error));
      } finally {
        if (!cancelled) setLoading(false);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [invalidateListRequest, onError, onSessionsChanged, restoreId]);

  const active = sessions.find((session) => session.id === activeId) ?? null;
  const hasExited = sessions.some((session) => !session.alive);
  const persistent = status?.persistent === true;
  const allLive =
    sessions.length >= TERMINAL_SESSION_LIMIT &&
    sessions.every((session) => session.alive);
  const newTerminalLabel = allLive
    ? `New terminal: all ${TERMINAL_SESSION_LIMIT} terminal sessions are running; close one first`
    : `New terminal: up to ${TERMINAL_SESSION_LIMIT} sessions; exited tabs are closed automatically when a slot is needed`;

  // The terminal outlives socket reconnects. Recreating it on every retry would
  // discard the visible scrollback before the daemon can replay its bounded buffer.
  useEffect(() => {
    if (!activeId) return;
    const container = containerRef.current;
    if (!container) return;

    const { term, fit } = createTerminal(container);
    termRef.current = term;
    hasOutput.current = false;

    const send = (value: unknown): void => {
      const socket = socketRef.current;
      if (socket?.readyState === 1) socket.send(JSON.stringify(value));
    };
    const resize = (): void => {
      if (!isFocusedWindow()) return;
      try {
        fit.fit();
        recordTerminalSize(container, term);
        send({ type: 'resize', cols: term.cols, rows: term.rows });
      } catch {
        // Ignore a resize before layout.
      }
    };
    const claim = (): void => {
      if (!isFocusedWindow()) return;
      try {
        fit.fit();
        recordTerminalSize(container, term);
      } catch {
        // Ignore a focus before layout.
      }
      send({ type: 'focus', cols: term.cols, rows: term.rows });
    };
    claimRef.current = claim;

    // xterm measured a cell when it opened; if the bundled face was still
    // loading, that measurement used the fallback. Wait for both committed
    // weights, then force a measurement and tell the PTY about the new size.
    void waitForMonoFont().then(() => {
      if (termRef.current !== term) return;
      try {
        remeasureTerminal(term, fit);
        recordTerminalSize(container, term);
        resize();
      } catch {
        // The panel may still be settling; the resize observer retries.
      }
    });

    const dataSubscription = term.onData((data) => send({ type: 'input', data }));

    const observer = new ResizeObserver(resize);
    observer.observe(container);
    window.addEventListener('resize', resize);
    window.addEventListener('focus', claim);
    const onVisibilityChange = (): void => {
      claim();
    };
    document.addEventListener('visibilitychange', onVisibilityChange);
    term.focus();

    return () => {
      observer.disconnect();
      window.removeEventListener('resize', resize);
      window.removeEventListener('focus', claim);
      document.removeEventListener('visibilitychange', onVisibilityChange);
      claimRef.current = null;
      dataSubscription.dispose();
      term.dispose();
      termRef.current = null;
    };
  }, [activeId]);

  // The socket effect can re-run for a retry or an explicit Reconnect without
  // touching the terminal above.
  useEffect(() => {
    if (!activeId) return;
    const term = termRef.current;
    if (!term) return;

    let disposed = false;
    let intentional = false;
    let recovering = false;
    let lastError: string | null = null;
    let probeSeq = 0;
    let probeController: AbortController | null = null;

    setConnection(reconnectAttempts.current > 0 ? 'reconnecting' : 'connecting');

    const socket = new WebSocket(wsUrl(activeId, term.cols, term.rows, isFocusedWindow()));
    socketRef.current = socket;

    async function probeAndReconnect(): Promise<void> {
      const seq = ++probeSeq;
      probeController?.abort();
      const controller = new AbortController();
      probeController = controller;
      try {
        const list = await api.getTerminals(controller.signal);
        if (disposed || seq !== probeSeq || controller.signal.aborted) return;
        const session = list.find((item) => item.id === activeId);
        if (!session || !session.alive) {
          setConnection((current) => (current === 'error' ? current : 'closed'));
          void refreshSessions();
          return;
        }
        setReconnectKey((key) => key + 1);
      } catch (error) {
        if (disposed || seq !== probeSeq) return;
        if (controller.signal.aborted || isAbortError(error)) return;
        // The brain is still restarting. The probe failing is expected, not a
        // reason to stop; keep backing off until it answers.
        if (!disposed) scheduleRetry();
      } finally {
        if (probeController === controller) probeController = null;
      }
    }

    function scheduleRetry(): void {
      if (disposed || intentional) return;
      const attempt = reconnectAttempts.current;
      reconnectAttempts.current = attempt + 1;
      setConnection('reconnecting');
      reconnectTimer.current = setTimeout(() => {
        reconnectTimer.current = null;
        if (!disposed) void probeAndReconnect();
      }, reconnectDelay(attempt));
    }

    const markClosed = (event: CloseEvent): void => {
      if (disposed) return;
      if (socketRef.current === socket) socketRef.current = null;
      // The one-shot re-ensure owns the recoverable close; another socket may
      // also close with the stale id while that attempt is still running.
      if (recovering || recoveryPending.current) return;
      if (event.code === TERMINAL_INPUT_TOO_LARGE_CODE) {
        // The PTY survives the detach, but the paste never reached it. Retrying
        // would close the next socket the same way without sending anything, so
        // make the lost input visible and leave reconnecting to the operator.
        term.write(`\r\n\x1b[31m[${TERMINAL_INPUT_TOO_LARGE_MESSAGE}]\x1b[0m\r\n`);
        setConnection('error');
        void refreshSessions();
        return;
      }
      if (intentional || !shouldAutoReconnect(event.code)) {
        if (lastError !== null) {
          term.write(`\r\n\x1b[31m${lastError}\x1b[0m\r\n`);
        }
        setConnection(event.code === 1008 || event.code === 1011 ? 'error' : 'closed');
        void refreshSessions();
        return;
      }
      scheduleRetry();
    };

    socket.onopen = () => {
      // A `ready` frame is the attach confirmation; ownership is claimed there,
      // after the server has registered its message handler.
    };
    socket.onerror = () => {
      // The close handler classifies the failure; retryable attempts stay quiet.
    };
    socket.onclose = markClosed;
    socket.onmessage = (event) => {
      if (disposed) return;
      try {
        const message = JSON.parse(String(event.data)) as {
          t?: string;
          data?: string;
          message?: string;
          code?: number;
          session?: TerminalSessionInfo;
        };
        if (message.t === 'data' && typeof message.data === 'string') {
          term.write(message.data);
          hasOutput.current = true;
        } else if (message.t === 'buffer' && typeof message.data === 'string') {
          // The daemon replays its whole bounded buffer, not a delta. Clear the
          // old view first so a reattach does not duplicate the surviving output.
          if (hasOutput.current) term.reset();
          term.write(message.data);
          hasOutput.current = true;
        } else if (message.t === 'ready' && message.session) {
          reconnectAttempts.current = 0;
          setConnection('connected');
          // The server has attached and registered its message handler; claim the
          // PTY size now so the focused window takes over from a background owner.
          claimRef.current?.();
          setSessions((current) => {
            const next = current.some((item) => item.id === message.session?.id)
              ? current.map((item) => (item.id === message.session?.id ? message.session! : item))
              : [...current, message.session!];
            sessionsRef.current = next;
            return next;
          });
          // Settle alive/attached from the server after a successful attach.
          void refreshSessions();
        } else if (message.t === 'error') {
          const errorMessage = message.message ?? 'terminal error';
          if (
            errorMessage === MISSING_SESSION_ERROR &&
            !recoveryAttempted.current &&
            !recoveryPending.current
          ) {
            // A shared auto-created shell can disappear before this tab attaches.
            // Try one fresh ensure instead of treating the session as fatal.
            recoveryAttempted.current = true;
            recoveryPending.current = true;
            recovering = true;
            setConnection('connecting');
            void recoverMissingSession(activeId);
            return;
          }
          // Do not paint yet: a 1013 attach failure is retryable, and painting on
          // every failed attempt would fill the scrollback with red noise.
          lastError = errorMessage;
        } else if (message.t === 'exit') {
          intentional = true;
          term.write(
            `\r\n\x1b[90m[shell exited${message.code == null ? '' : `: ${message.code}`}]\x1b[0m\r\n`,
          );
        } else if (message.t === 'closed') {
          intentional = true;
          term.write('\r\n\x1b[90m[terminal closed]\x1b[0m\r\n');
        }
      } catch {
        // Ignore malformed frames.
      }
    };

    return () => {
      disposed = true;
      intentional = true;
      probeSeq += 1;
      probeController?.abort();
      probeController = null;
      if (reconnectTimer.current !== null) {
        clearTimeout(reconnectTimer.current);
        reconnectTimer.current = null;
      }
      if (socketRef.current === socket) socketRef.current = null;
      socket.close();
    };
  }, [activeId, recoverMissingSession, reconnectKey, refreshSessions]);

  /** Apply a completed close locally. The server already has no such session. */
  function applyClosedSession(id: string) {
    invalidateListRequest();
    const next = sessionsRef.current.filter((session) => session.id !== id);
    sessionsRef.current = next;
    setSessions(next);
    if (id === activeId) {
      setActiveId(pickTerminalSession(next, null));
      setConnection('closed');
    }
    onSessionsChanged?.();
    announceTerminalSessionsChanged();
  }

  async function closeSession(id: string) {
    try {
      await api.closeTerminal(id);
      applyClosedSession(id);
    } catch (error) {
      // Another tab, a create-time eviction, or an external kill may have
      // removed the session first. A 404 means the desired state already holds.
      if (error instanceof ApiError && error.status === 404) {
        applyClosedSession(id);
        return;
      }
      onError(describeError(error));
    }
  }

  async function closeExited() {
    if (closingExitedRef.current) return;
    const exited = sessionsRef.current
      .filter((session) => !session.alive)
      .sort((a, b) => a.createdAt - b.createdAt || a.id.localeCompare(b.id));
    if (exited.length === 0) return;

    closingExitedRef.current = true;
    setClosingExited(true);
    let firstFailure: unknown = null;
    try {
      for (const session of exited) {
        try {
          await api.closeTerminal(session.id);
        } catch (error) {
          if (error instanceof ApiError && error.status === 404) continue;
          if (firstFailure === null) firstFailure = error;
        }
      }

      if (firstFailure === null) {
        // The local removal is authoritative for this run. Bump the sequence so a
        // list response started before the bulk close cannot restore dead tabs.
        invalidateListRequest();
        const closed = new Set(exited.map((session) => session.id));
        const next = sessionsRef.current.filter((session) => !closed.has(session.id));
        sessionsRef.current = next;
        setSessions(next);
        const nextActiveId = pickTerminalSession(
          next,
          next.some((session) => session.id === activeIdRef.current)
            ? activeIdRef.current
            : null,
        );
        setActiveId(nextActiveId);
        if (nextActiveId === null) setConnection('closed');
        updateTerminalLayout({ activeId: nextActiveId });
        onSessionsChanged?.();
      } else {
        // A failed delete may have left its session alive, so reconcile with the
        // server instead of assuming the local list is still accurate.
        const refreshed = await refreshSessions(activeIdRef.current);
        if (refreshed === null) onSessionsChanged?.();
        onError(describeError(firstFailure));
      }
    } finally {
      closingExitedRef.current = false;
      setClosingExited(false);
      announceTerminalSessionsChanged();
    }
  }

  return (
    <section
      data-testid="terminal-panel"
      className={cn(
        'fixed z-50 hidden flex-col border-t border-zinc-800 bg-zinc-950 shadow-2xl md:flex',
        maximized ? 'inset-0' : 'inset-x-0 bottom-0 md:left-56',
      )}
      style={maximized ? undefined : { height: panelSize.size }}
      aria-label="Terminal"
    >
      {!maximized ? (
        <PanelResizeHandle
          orientation="horizontal"
          label="Resize terminal"
          testId="terminal-resize"
          className="top-0"
          onPointerDown={panelSize.onPointerDown}
          onDoubleClick={panelSize.onDoubleClick}
          onKeyDown={panelSize.onKeyDown}
        />
      ) : null}
      <div className="flex items-center gap-1 overflow-x-auto border-b border-zinc-800 px-2 py-1">
        {sessions.map((session, index) => (
          <div
            key={session.id}
            className={cn(
              'flex shrink-0 items-center gap-1 rounded border px-1 text-[11px]',
              session.id === activeId
                ? 'border-zinc-700 bg-zinc-800 text-zinc-100'
                : 'border-transparent text-zinc-500 hover:bg-zinc-900',
            )}
          >
            <button
              type="button"
              className="flex items-center gap-1 px-1 py-0.5"
              onClick={() => setActiveId(session.id)}
              title={`${session.shell} · ${session.cwd} · pid ${session.pid}`}
            >
              <span
                className={cn(
                  'h-1.5 w-1.5 rounded-full',
                  session.alive ? 'bg-emerald-400' : 'bg-zinc-600',
                )}
              />
              #{index + 1} {shortCwd(session.cwd)}
            </button>
            <button
              type="button"
              aria-label={`Close terminal ${index + 1}`}
              className="px-1 text-zinc-600 hover:text-red-400"
              onClick={() => void closeSession(session.id)}
            >
              ×
            </button>
          </div>
        ))}
        <button
          type="button"
          data-testid="terminal-new"
          aria-label={newTerminalLabel}
          title={newTerminalLabel}
          className="shrink-0 rounded px-2 py-0.5 text-sm text-zinc-500 hover:bg-zinc-800 hover:text-zinc-200 disabled:cursor-not-allowed disabled:opacity-40 disabled:hover:bg-transparent disabled:hover:text-zinc-500"
          disabled={loading || creating}
          onClick={() => void newTerminal()}
        >
          +
        </button>
      </div>

      <header className="flex items-center gap-2 border-b border-zinc-800 px-3 py-1.5">
        <span className="text-xs font-semibold uppercase tracking-widest text-zinc-400">
          Terminal
        </span>
        <span className="min-w-0 flex-1 truncate font-mono text-[10px] text-zinc-600">
          {active ? `${active.shell} · ${active.cwd}` : 'no active terminal'}
        </span>
        <span
          className={cn(
            'text-[10px]',
            connection === 'connected'
              ? 'text-emerald-400'
              : connection === 'error'
                ? 'text-red-400'
                : 'text-amber-400',
          )}
        >
          {connection === 'reconnecting' ? 'reconnecting…' : connection}
        </span>
        {hasExited && (
          <Button
            variant="ghost"
            size="sm"
            data-testid="terminal-close-exited"
            aria-label="Close all exited terminals"
            title="Close every exited terminal tab; running shells are left alone."
            disabled={closingExited}
            onClick={() => void closeExited()}
          >
            Close exited
          </Button>
        )}
        <Button
          variant="ghost"
          size="sm"
          disabled={!active}
          onClick={() => {
            reconnectAttempts.current = 0;
            setReconnectKey((key) => key + 1);
          }}
        >
          Reconnect
        </Button>
        <IconButton
          label={maximized ? 'Restore terminal' : 'Maximize terminal'}
          onClick={onToggleMaximize}
        >
          {maximized ? '⤡' : '⤢'}
        </IconButton>
        <IconButton label="Hide terminal panel" onClick={onClose}>
          ×
        </IconButton>
      </header>

      <div
        data-testid="terminal-persistence"
        className={cn(
          'border-b border-zinc-800 px-3 py-1 text-[10px]',
          persistent ? 'text-emerald-400' : 'text-amber-400',
        )}
      >
        {persistent
          ? 'Persistent — shells survive a brain restart'
          : 'In-process: shells stop when the brain restarts'}
      </div>

      {loading ? (
        <div className="flex min-h-0 flex-1 items-center justify-center text-xs text-zinc-500">
          Loading terminals…
        </div>
      ) : active ? (
        <div
          ref={containerRef}
          data-testid="terminal-body"
          className="min-h-0 flex-1 overflow-hidden bg-zinc-950 p-1"
          onClick={() => {
            containerRef.current?.querySelector('textarea')?.focus();
            // Recover ownership if a focus/visibility event was missed.
            claimRef.current?.();
          }}
        />
      ) : (
        <div className="flex min-h-0 flex-1 flex-col items-center justify-center gap-2 text-xs text-zinc-500">
          <p>No terminal sessions. Hiding keeps sessions alive; closing a tab ends it.</p>
          <Button variant="secondary" size="sm" disabled={creating} onClick={() => void newTerminal()}>
            New terminal
          </Button>
        </div>
      )}
    </section>
  );
}
