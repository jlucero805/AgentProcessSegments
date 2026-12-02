import { useCallback, useEffect, useRef, useState } from 'react';
import { FitAddon } from '@xterm/addon-fit';
import { Terminal } from '@xterm/xterm';
import '@xterm/xterm/css/xterm.css';
import { api, describeError } from './api';
import { reconnectDelay, shouldAutoReconnect } from './terminalConnection';
import {
  pickTerminalSession,
  readTerminalLayout,
  updateTerminalLayout,
} from './terminalLayout';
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

function wsUrl(sessionId: string, cols: number, rows: number): string {
  const protocol = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
  const query = new URLSearchParams({
    sessionId,
    cols: String(cols),
    rows: String(rows),
  });
  return `${protocol}//${window.location.host}/ws/terminal?${query.toString()}`;
}

function shortCwd(cwd: string): string {
  const parts = cwd.split('/').filter(Boolean);
  return parts[parts.length - 1] ?? cwd;
}

/**
 * Shown when a restored panel cannot reach a working terminal backend. It stays
 * visible instead of silently disappearing, and never opens a session API call.
 */
export function TerminalUnavailable({ onClose }: { onClose: () => void }) {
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
      <p className="px-3 py-4 text-xs text-amber-300">
        Terminal unavailable — the server has terminals disabled or cannot reach the terminal
        daemon.
      </p>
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
  const containerRef = useRef<HTMLDivElement>(null);
  // Read the stored id once, but do not make it live until the session list has
  // confirmed it still exists; otherwise the socket would open against a stale id.
  const [restoreId] = useState<string | null>(() => readTerminalLayout().activeId);
  const [sessions, setSessions] = useState<TerminalSessionInfo[]>([]);
  const [activeId, setActiveId] = useState<string | null>(null);
  const [connection, setConnection] = useState<Connection>('connecting');
  const [reconnectKey, setReconnectKey] = useState(0);
  const [loading, setLoading] = useState(true);
  const reconnectAttempts = useRef(0);
  const reconnectTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const termRef = useRef<Terminal | null>(null);
  const socketRef = useRef<WebSocket | null>(null);
  const hasOutput = useRef(false);
  const persistedActiveId = useRef<string | null | undefined>(undefined);
  // Older list responses lose to a newer request or a local create/close.
  const listSeq = useRef(0);

  useEffect(() => {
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
    (list: TerminalSessionInfo[]) => {
      setSessions(list);
      setActiveId((current) => pickTerminalSession(list, current));
      onSessionsChanged?.();
    },
    [onSessionsChanged],
  );

  const refreshSessions = useCallback(async () => {
    const seq = ++listSeq.current;
    try {
      const list = await api.getTerminals();
      if (seq !== listSeq.current) return;
      applySessionList(list);
    } catch (error) {
      if (seq === listSeq.current) onError(describeError(error));
    }
  }, [applySessionList, onError]);

  const syncSessions = useCallback(async () => {
    const seq = ++listSeq.current;
    try {
      const list = await api.getTerminals();
      if (seq !== listSeq.current) return;
      applySessionList(list);
    } catch {
      // A sibling tab's announcement is advisory. Keep the current strip; the
      // next signal or reconnect retries.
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

  const newTerminal = useCallback(async () => {
    try {
      const created = await api.createTerminal();
      listSeq.current += 1;
      setSessions((current) => [...current, created]);
      setActiveId(created.id);
      onSessionsChanged?.();
      announceTerminalSessionsChanged();
    } catch (error) {
      onError(describeError(error));
    }
  }, [onError, onSessionsChanged]);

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
        listSeq.current += 1;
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
  }, [onError, onSessionsChanged, restoreId]);

  const active = sessions.find((session) => session.id === activeId) ?? null;
  const persistent = status?.persistent === true;

  // The terminal outlives socket reconnects. Recreating it on every retry would
  // discard the visible scrollback before the daemon can replay its bounded buffer.
  useEffect(() => {
    if (!activeId) return;
    const container = containerRef.current;
    if (!container) return;

    const term = new Terminal({
      cursorBlink: true,
      fontFamily: 'ui-monospace, SFMono-Regular, Menlo, Consolas, monospace',
      fontSize: 12,
      lineHeight: 1.2,
      scrollback: 5000,
      theme: {
        background: '#09090b',
        foreground: '#d4d4d8',
        cursor: '#a1a1aa',
        selectionBackground: '#3f3f46',
      },
    });
    const fit = new FitAddon();
    term.loadAddon(fit);
    term.open(container);
    try {
      fit.fit();
    } catch {
      // The panel may mount while its height is still settling.
    }
    termRef.current = term;
    hasOutput.current = false;

    const send = (value: unknown): void => {
      const socket = socketRef.current;
      if (socket?.readyState === 1) socket.send(JSON.stringify(value));
    };
    const resize = (): void => {
      try {
        fit.fit();
        send({ type: 'resize', cols: term.cols, rows: term.rows });
      } catch {
        // Ignore a resize before layout.
      }
    };

    const dataSubscription = term.onData((data) => send({ type: 'input', data }));

    const observer = new ResizeObserver(resize);
    observer.observe(container);
    window.addEventListener('resize', resize);
    term.focus();

    return () => {
      observer.disconnect();
      window.removeEventListener('resize', resize);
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
    let lastError: string | null = null;

    setConnection(reconnectAttempts.current > 0 ? 'reconnecting' : 'connecting');

    const socket = new WebSocket(wsUrl(activeId, term.cols, term.rows));
    socketRef.current = socket;

    async function probeAndReconnect(): Promise<void> {
      try {
        const list = await api.getTerminals();
        if (disposed) return;
        const session = list.find((item) => item.id === activeId);
        if (!session || !session.alive) {
          setConnection((current) => (current === 'error' ? current : 'closed'));
          void refreshSessions();
          return;
        }
        setReconnectKey((key) => key + 1);
      } catch {
        // The brain is still restarting. The probe failing is expected, not a
        // reason to stop; keep backing off until it answers.
        if (!disposed) scheduleRetry();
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
      // A `ready` frame is the attach confirmation; an accepted socket may still
      // be closed before the server has attached to the PTY.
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
          setSessions((current) => {
            const next = current.some((item) => item.id === message.session?.id)
              ? current.map((item) => (item.id === message.session?.id ? message.session! : item))
              : [...current, message.session!];
            return next;
          });
          // Settle alive/attached from the server after a successful attach.
          void refreshSessions();
        } else if (message.t === 'error') {
          // Do not paint yet: a 1013 attach failure is retryable, and painting on
          // every failed attempt would fill the scrollback with red noise.
          lastError = message.message ?? 'terminal error';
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
      if (reconnectTimer.current !== null) {
        clearTimeout(reconnectTimer.current);
        reconnectTimer.current = null;
      }
      if (socketRef.current === socket) socketRef.current = null;
      socket.close();
    };
  }, [activeId, reconnectKey, refreshSessions]);

  async function closeSession(id: string) {
    try {
      await api.closeTerminal(id);
      listSeq.current += 1;
      const next = sessions.filter((session) => session.id !== id);
      setSessions(next);
      if (id === activeId) {
        setActiveId(pickTerminalSession(next, null));
        setConnection('closed');
      }
      onSessionsChanged?.();
      announceTerminalSessionsChanged();
    } catch (error) {
      onError(describeError(error));
    }
  }

  return (
    <section
      data-testid="terminal-panel"
      className={cn(
        'fixed z-50 hidden flex-col border-t border-zinc-800 bg-zinc-950 shadow-2xl md:flex',
        maximized ? 'inset-0' : 'inset-x-0 bottom-0 h-[45vh] md:left-56',
      )}
      aria-label="Terminal"
    >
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
          aria-label="New terminal"
          className="shrink-0 rounded px-2 py-0.5 text-sm text-zinc-500 hover:bg-zinc-800 hover:text-zinc-200"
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
          onClick={() => containerRef.current?.querySelector('textarea')?.focus()}
        />
      ) : (
        <div className="flex min-h-0 flex-1 flex-col items-center justify-center gap-2 text-xs text-zinc-500">
          <p>No terminal sessions. Hiding keeps sessions alive; closing a tab ends it.</p>
          <Button variant="secondary" size="sm" onClick={() => void newTerminal()}>
            New terminal
          </Button>
        </div>
      )}
    </section>
  );
}
