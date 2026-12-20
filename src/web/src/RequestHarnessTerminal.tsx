import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react';
import type { Terminal } from '@xterm/xterm';
import '@xterm/xterm/css/xterm.css';
import { ApiError, api, describeError, isAbortError } from './api';
import { remeasureTerminal, waitForMonoFont } from './fonts';
import { reconnectDelay, shouldAutoReconnect } from './terminalConnection';
import { recordTerminalSize } from './terminalMetrics';
import { createTerminal } from './terminalOptions';
import { TranscriptList } from './TranscriptList';
import type { RequestTerminalStatus, TerminalSessionInfo, TranscriptMsg } from './types';
import { Button, cn } from './ui';

const MISSING_SESSION_ERROR = 'terminal session not found';
const BUSY_POLL_MS = 2_000;

type Phase = 'loading' | 'ready' | 'busy' | 'unavailable' | 'error' | 'closed' | 'exited';
type Connection = 'connecting' | 'connected' | 'reconnecting' | 'closed';

function wsUrl(sessionId: string, cols: number, rows: number): string {
  const protocol = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
  const query = new URLSearchParams({ sessionId, cols: String(cols), rows: String(rows) });
  return `${protocol}//${window.location.host}/ws/terminal?${query.toString()}`;
}

function isFocusedWindow(): boolean {
  return document.visibilityState === 'visible' && document.hasFocus();
}

interface TerminalSurfaceProps {
  sessionId: string;
  disabled: boolean;
  onExit: (code: number | null) => void;
  onMissing: () => void;
  onError: (message: string) => void;
  onConnection: (connection: Connection) => void;
}

/**
 * One xterm attached to one server-owned PTY. The request terminal and the
 * desktop panel use the same `/ws/terminal` protocol, caps, and replay frames.
 */
function TerminalSurface({
  sessionId,
  disabled,
  onExit,
  onMissing,
  onError,
  onConnection,
}: TerminalSurfaceProps) {
  const containerRef = useRef<HTMLDivElement>(null);
  const termRef = useRef<Terminal | null>(null);
  const socketRef = useRef<WebSocket | null>(null);
  const disabledRef = useRef(disabled);
  const missingRef = useRef(false);
  const callbacks = useRef({ onExit, onMissing, onError, onConnection });

  useEffect(() => {
    disabledRef.current = disabled;
  }, [disabled]);

  useEffect(() => {
    callbacks.current = { onExit, onMissing, onError, onConnection };
  }, [onConnection, onError, onExit, onMissing]);

  useEffect(() => {
    const container = containerRef.current;
    if (!container) return;
    missingRef.current = false;
    let created: ReturnType<typeof createTerminal>;
    try {
      created = createTerminal(container);
    } catch {
      // A non-canvas test environment or a missing layout can fail xterm open.
      // The pane header and fallback still work; the next mount retries.
      return;
    }
    const { term, fit } = created;
    termRef.current = term;
    term.focus();

    let disposed = false;
    let intentional = false;
    let attempts = 0;
    let retry: ReturnType<typeof setTimeout> | null = null;

    const send = (value: unknown): void => {
      const socket = socketRef.current;
      if (socket?.readyState === 1) socket.send(JSON.stringify(value));
    };
    const resize = (): void => {
      if (!isFocusedWindow() || disabledRef.current) return;
      try {
        fit.fit();
        recordTerminalSize(container, term);
        send({ type: 'resize', cols: term.cols, rows: term.rows });
      } catch {
        // Ignore a resize before layout.
      }
    };
    const claim = (): void => {
      if (!isFocusedWindow() || disabledRef.current) return;
      try {
        fit.fit();
        recordTerminalSize(container, term);
      } catch {
        // Ignore a focus before layout.
      }
      send({ type: 'focus', cols: term.cols, rows: term.rows });
    };

    // The pane may open before the bundled face finishes loading. Remeasure
    // after both weights are ready so the PTY size follows the real cell width.
    void waitForMonoFont().then(() => {
      if (termRef.current !== term) return;
      try {
        remeasureTerminal(term, fit);
        recordTerminalSize(container, term);
        resize();
      } catch {
        // The pane may still be settling; the resize observer retries.
      }
    });

    const dataSubscription = term.onData((data) => {
      if (!disabledRef.current) send({ type: 'input', data });
    });
    const observer = new ResizeObserver(resize);
    observer.observe(container);
    window.addEventListener('resize', resize);
    window.addEventListener('focus', claim);
    const onVisibilityChange = (): void => claim();
    document.addEventListener('visibilitychange', onVisibilityChange);

    const connect = (): void => {
      if (disposed) return;
      if (typeof WebSocket === 'undefined') {
        callbacks.current.onConnection('closed');
        return;
      }
      callbacks.current.onConnection(attempts === 0 ? 'connecting' : 'reconnecting');
      const socket = new WebSocket(wsUrl(sessionId, term.cols, term.rows));
      socketRef.current = socket;
      let hasOutput = false;

      socket.onopen = () => {
        // `ready` confirms the attach; claiming here keeps the focused tab as
        // the resize owner once the server has registered the listener.
      };
      socket.onmessage = (event) => {
        if (disposed) return;
        try {
          const message = JSON.parse(String(event.data)) as {
            t?: string;
            data?: string;
            message?: string;
            code?: number;
          };
          if (message.t === 'data' && typeof message.data === 'string') {
            term.write(message.data);
            hasOutput = true;
          } else if (message.t === 'buffer' && typeof message.data === 'string') {
            if (hasOutput) term.reset();
            term.write(message.data);
            hasOutput = true;
          } else if (message.t === 'ready') {
            attempts = 0;
            callbacks.current.onConnection('connected');
            claim();
          } else if (message.t === 'error') {
            const text = message.message ?? 'terminal error';
            if (text === MISSING_SESSION_ERROR && !missingRef.current) {
              missingRef.current = true;
              callbacks.current.onMissing();
              return;
            }
            callbacks.current.onError(text);
          } else if (message.t === 'exit') {
            intentional = true;
            // Stop resize/focus frames synchronously; the disabled prop only
            // catches up on the next render, and a late font remeasure must not
            // poke a session that has already gone away.
            disabledRef.current = true;
            term.write(
              `\r\n\x1b[90m[harness exited${message.code == null ? '' : `: ${message.code}`}]\x1b[0m\r\n`,
            );
            callbacks.current.onExit(message.code ?? null);
          } else if (message.t === 'closed') {
            intentional = true;
            disabledRef.current = true;
            term.write('\r\n\x1b[90m[terminal closed]\x1b[0m\r\n');
            callbacks.current.onExit(message.code ?? null);
          }
        } catch {
          // Ignore malformed frames.
        }
      };
      socket.onerror = () => {
        // The close handler classifies and reports the failure.
      };
      socket.onclose = (event) => {
        if (disposed) return;
        if (socketRef.current === socket) socketRef.current = null;
        if (intentional || !shouldAutoReconnect(event.code)) {
          callbacks.current.onConnection('closed');
          return;
        }
        attempts += 1;
        callbacks.current.onConnection('reconnecting');
        retry = setTimeout(connect, reconnectDelay(attempts - 1));
      };
    };

    connect();

    return () => {
      disposed = true;
      intentional = true;
      if (retry !== null) clearTimeout(retry);
      observer.disconnect();
      window.removeEventListener('resize', resize);
      window.removeEventListener('focus', claim);
      document.removeEventListener('visibilitychange', onVisibilityChange);
      dataSubscription.dispose();
      socketRef.current?.close();
      socketRef.current = null;
      term.dispose();
      termRef.current = null;
    };
  }, [sessionId]);

  return <div ref={containerRef} className="h-full w-full overflow-hidden bg-zinc-950 p-2" />;
}

export interface RequestHarnessTerminalProps {
  requestId: string;
  harnessLabel: string;
  modelLabel: string;
  effortLabel: string;
  /** Request branch for the header label; absent until a worktree branch exists. */
  branch?: string | null;
  /** Reports the branch a status read learned, e.g. after the first ensure. */
  onBranch?: (branch: string | null) => void;
  onError: (message: string) => void;
  /** Read-only structured transcript for diagnosis; never used as the chat. */
  transcript?: TranscriptMsg[];
  /** Text of a turn that is still running, shown after the saved transcript. */
  liveText?: string;
  /** Rendered when the terminal backend is unavailable; usually the legacy chat. */
  fallback?: ReactNode;
}

/**
 * The request conversation as a native harness TUI. The server owns the PTY,
 * worktree, MCP config, and session id. While the master is running a structured
 * turn the pane disables input and re-ensures when the turn is idle.
 */
export function RequestHarnessTerminal({
  requestId,
  harnessLabel,
  modelLabel,
  effortLabel,
  branch,
  onBranch,
  onError,
  transcript,
  liveText,
  fallback,
}: RequestHarnessTerminalProps) {
  const [phase, setPhase] = useState<Phase>('loading');
  const [session, setSession] = useState<TerminalSessionInfo | null>(null);
  const [connection, setConnection] = useState<Connection>('connecting');
  const [message, setMessage] = useState('');
  const [maximized, setMaximized] = useState(false);
  const [showTranscript, setShowTranscript] = useState(false);
  const [reopenKey, setReopenKey] = useState(0);
  const [held, setHeld] = useState(false);
  const [takingOver, setTakingOver] = useState(false);
  const mounted = useRef(true);
  const recovery = useRef(false);
  const closing = useRef(false);
  // A status read can outlive the request it was for. Both refs update after a
  // commit, and the id ref is declared first so a stale read can never report
  // one request's branch through another request's callback.
  const requestIdRef = useRef<string | null>(requestId);
  const postEnsureStatus = useRef<AbortController | null>(null);
  const exitStatus = useRef<AbortController | null>(null);
  const exitStatusSeq = useRef(0);
  const ensureSeq = useRef(0);
  // Reported through a ref: a caller's inline callback must never restart the
  // ensure effect, which is what owns the PTY and the harness session.
  const onBranchRef = useRef(onBranch);

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      requestIdRef.current = null;
      ensureSeq.current += 1;
      exitStatusSeq.current += 1;
      postEnsureStatus.current?.abort();
      postEnsureStatus.current = null;
      exitStatus.current?.abort();
      exitStatus.current = null;
    };
  }, []);

  useEffect(() => {
    requestIdRef.current = requestId;
    return () => {
      requestIdRef.current = null;
      ensureSeq.current += 1;
      exitStatusSeq.current += 1;
      postEnsureStatus.current?.abort();
      postEnsureStatus.current = null;
      exitStatus.current?.abort();
      exitStatus.current = null;
    };
  }, [requestId]);

  useEffect(() => {
    onBranchRef.current = onBranch;
  }, [onBranch]);

  // One place applies a status read. The branch may be the one a first ensure
  // just stored, and an older server omits it, so keep the last known value.
  const applyStatus = useCallback((id: string, status: RequestTerminalStatus) => {
    if (!mounted.current || id !== requestIdRef.current) return;
    setHeld(status.humanHeld);
    if (status.branch !== undefined) onBranchRef.current?.(status.branch);
  }, []);

  const ensure = useCallback(async () => {
    // Defer the first state write so an effect mount cannot cascade renders.
    await Promise.resolve();
    const seq = ++ensureSeq.current;
    postEnsureStatus.current?.abort();
    postEnsureStatus.current = null;
    closing.current = false;
    setPhase('loading');
    setMessage('');
    try {
      const result = await api.ensureRequestTerminal(requestId);
      if (!mounted.current || requestIdRef.current !== requestId || seq !== ensureSeq.current)
        return;
      if (!result?.session) throw new Error('request terminal ensure returned no session');
      setSession(result.session);
      setPhase(result.session.alive ? 'ready' : 'exited');
      const controller = new AbortController();
      postEnsureStatus.current = controller;
      void api
        .getRequestTerminal(requestId, controller.signal)
        .then((status) => {
          if (
            postEnsureStatus.current !== controller ||
            controller.signal.aborted ||
            !mounted.current ||
            requestIdRef.current !== requestId
          ) {
            return;
          }
          applyStatus(requestId, status);
        })
        .catch(() => {
          // A post-ensure status read is advisory; keep the last known branch.
        })
        .finally(() => {
          if (postEnsureStatus.current === controller) postEnsureStatus.current = null;
        });
    } catch (error) {
      if (!mounted.current || requestIdRef.current !== requestId || seq !== ensureSeq.current)
        return;
      if (error instanceof ApiError && error.code === 'session_busy') {
        setPhase('busy');
        setMessage(error.message);
        return;
      }
      if (error instanceof ApiError && error.status === 503) {
        setPhase('unavailable');
        setMessage(describeError(error));
        return;
      }
      setPhase('error');
      setMessage(describeError(error));
      onError(describeError(error));
    }
  }, [applyStatus, onError, requestId]);

  useEffect(() => {
    void (async () => {
      await ensure();
    })();
  }, [ensure, harnessLabel, modelLabel, effortLabel, reopenKey]);

  // A master turn owns the conversation. Poll its status with a cancellable timer
  // instead of holding an input socket open, then re-ensure when it goes idle.
  useEffect(() => {
    if (phase !== 'busy') return;
    let disposed = false;
    let pollSeq = 0;
    let active: AbortController | null = null;
    const poll = async () => {
      const seq = ++pollSeq;
      active?.abort();
      const controller = new AbortController();
      active = controller;
      try {
        const status = await api.getRequestTerminal(requestId, controller.signal);
        if (
          disposed ||
          seq !== pollSeq ||
          active !== controller ||
          controller.signal.aborted ||
          !mounted.current ||
          requestIdRef.current !== requestId
        ) {
          return;
        }
        applyStatus(requestId, status);
        if (status.owner !== 'master' && status.agentStatus !== 'working') {
          void ensure();
        }
      } catch (error) {
        if (
          disposed ||
          seq !== pollSeq ||
          active !== controller ||
          !mounted.current ||
          requestIdRef.current !== requestId
        ) {
          return;
        }
        if (controller.signal.aborted || isAbortError(error)) return;
        // Keep polling; the brain may still be restarting.
      } finally {
        if (active === controller) active = null;
      }
    };
    const timer = setInterval(() => void poll(), BUSY_POLL_MS);
    return () => {
      disposed = true;
      pollSeq += 1;
      active?.abort();
      active = null;
      clearInterval(timer);
    };
  }, [applyStatus, ensure, phase, requestId]);

  const recoverMissing = useCallback(() => {
    if (recovery.current) {
      setPhase('error');
      setMessage(MISSING_SESSION_ERROR);
      onError(MISSING_SESSION_ERROR);
      return;
    }
    recovery.current = true;
    void ensure().finally(() => {
      recovery.current = false;
    });
  }, [ensure, onError]);

  const onExit = useCallback(() => {
    if (closing.current) return;
    // A close can be the master taking the lease or the TUI exiting naturally.
    // Ask the server which one before showing a dead pane: a master turn should
    // switch to the busy poll and reattach automatically.
    const seq = ++exitStatusSeq.current;
    exitStatus.current?.abort();
    const controller = new AbortController();
    exitStatus.current = controller;
    void (async () => {
      try {
        const status = await api.getRequestTerminal(requestId, controller.signal);
        if (
          seq !== exitStatusSeq.current ||
          exitStatus.current !== controller ||
          controller.signal.aborted ||
          !mounted.current ||
          requestIdRef.current !== requestId
        ) {
          return;
        }
        applyStatus(requestId, status);
        if (status.owner === 'master' || status.agentStatus === 'working') {
          setPhase('busy');
          setMessage('The master is running this request.');
          return;
        }
      } catch (error) {
        if (
          seq !== exitStatusSeq.current ||
          exitStatus.current !== controller ||
          !mounted.current ||
          requestIdRef.current !== requestId
        ) {
          return;
        }
        if (controller.signal.aborted || isAbortError(error)) return;
        // Fall through to the exited state; Reopen is always available.
      } finally {
        if (exitStatus.current === controller) exitStatus.current = null;
      }
      if (
        seq === exitStatusSeq.current &&
        !controller.signal.aborted &&
        mounted.current &&
        requestIdRef.current === requestId
      ) {
        setPhase('exited');
      }
    })();
  }, [applyStatus, requestId]);
  const onConnection = useCallback((next: Connection) => {
    setConnection(next);
  }, []);

  const close = async (): Promise<void> => {
    closing.current = true;
    try {
      await api.closeRequestTerminal(requestId);
      setPhase('closed');
      setSession(null);
    } catch (error) {
      closing.current = false;
      onError(describeError(error));
    }
  };

  const takeOver = async (): Promise<void> => {
    setTakingOver(true);
    try {
      const status = await api.takeOverRequestTerminal(requestId);
      if (mounted.current) {
        applyStatus(requestId, status);
        setMessage('Stopping the master and handing you control…');
      }
    } catch (error) {
      onError(describeError(error));
    } finally {
      if (mounted.current) setTakingOver(false);
    }
  };

  const handBack = async (): Promise<void> => {
    try {
      const status = await api.handBackRequestTerminal(requestId);
      if (mounted.current) {
        applyStatus(requestId, status);
        setMessage('Handed back to the master.');
      }
    } catch (error) {
      onError(describeError(error));
    }
  };

  const unavailable = phase === 'unavailable' || phase === 'error';
  // The transcript is a read-only view of the conversation, not a terminal
  // surface, so it carries neither the terminal's lifecycle chrome nor the
  // fallback chat, which would render the same thread a second time.
  const transcriptView = showTranscript && Boolean(transcript);
  // The request branch identifies the checkout better than the host-specific
  // worktree path; a request without one shows no location.
  const contextLabel =
    phase === 'busy'
      ? 'master working'
      : phase === 'exited'
        ? 'exited'
        : connection === 'reconnecting'
          ? 'reconnecting…'
          : session
            ? branch?.trim() || ''
            : '';

  return (
    <section
      data-testid="request-harness-terminal"
      data-phase={phase}
      data-view={transcriptView ? 'transcript' : 'terminal'}
      className={cn(
        'flex flex-col overflow-hidden border border-zinc-800 bg-zinc-950',
        maximized ? 'fixed inset-3 z-50 rounded-lg shadow-2xl' : 'rounded-md',
      )}
    >
      <header className="flex flex-wrap items-center gap-2 border-b border-zinc-800 px-3 py-1.5">
        <span className="text-xs font-semibold uppercase tracking-widest text-zinc-400">
          Terminal
        </span>
        {transcriptView ? null : (
          <span
            data-testid="request-terminal-status"
            className={cn(
              'inline-block h-2 w-2 rounded-full',
              connection === 'connected' && phase === 'ready'
                ? 'bg-emerald-500'
                : connection === 'reconnecting' || phase === 'loading'
                  ? 'bg-amber-500'
                  : 'bg-zinc-600',
            )}
          />
        )}
        <span className="truncate text-[11px] text-zinc-500">
          {harnessLabel} · {modelLabel || 'default model'}
          {effortLabel ? ` · ${effortLabel}` : ''}
        </span>
        <span className="min-w-0 flex-1" />
        {transcriptView ? null : (
          <span
            data-testid="request-terminal-context"
            className="max-w-48 truncate text-[11px] text-zinc-500"
            title={contextLabel || undefined}
          >
            {contextLabel}
          </span>
        )}
        {transcript ? (
          <Button
            variant="ghost"
            size="sm"
            data-testid="request-transcript-toggle"
            aria-pressed={showTranscript}
            aria-label="Show structured transcript"
            onClick={() => setShowTranscript((value) => !value)}
          >
            Transcript
          </Button>
        ) : null}
        {held && phase !== 'closed' ? (
          <Button variant="secondary" size="sm" onClick={() => void handBack()}>
            Hand to master
          </Button>
        ) : null}
        <Button
          variant="ghost"
          size="sm"
          onClick={() => setMaximized((value) => !value)}
          aria-label={maximized ? 'Restore request terminal' : 'Maximize request terminal'}
        >
          {maximized ? 'Restore' : 'Maximize'}
        </Button>
        {!transcriptView && session && phase !== 'closed' ? (
          <Button variant="ghost" size="sm" onClick={() => void close()} aria-label="Close request terminal">
            Close
          </Button>
        ) : null}
        {!transcriptView && (phase === 'closed' || phase === 'exited') ? (
          <Button
            variant="secondary"
            size="sm"
            onClick={() => {
              setReopenKey((key) => key + 1);
            }}
          >
            Reopen
          </Button>
        ) : null}
      </header>

      {phase === 'busy' && !transcriptView ? (
        <div className="flex flex-wrap items-center gap-2 border-b border-zinc-800 bg-amber-950/30 px-3 py-2 text-xs text-amber-200">
          <span className="min-w-0 flex-1">
            Master is working. Watch it live below, or take over; your terminal reattaches
            automatically.
          </span>
          <Button
            variant="secondary"
            size="sm"
            disabled={takingOver}
            onClick={() => void takeOver()}
          >
            {takingOver ? 'Taking over…' : 'Take over'}
          </Button>
        </div>
      ) : null}

      {unavailable && !transcriptView ? (
        <div className="space-y-2 border-b border-zinc-800 bg-amber-950/30 px-3 py-3">
          <p className="text-xs text-amber-200">
            {message || 'The request terminal is unavailable.'} You can keep working with the text
            chat below, or retry once the terminal daemon is reachable.
          </p>
          <Button variant="secondary" size="sm" onClick={() => void ensure()}>
            Retry terminal
          </Button>
        </div>
      ) : null}

      {showTranscript && transcript ? (
        <div className={cn('min-h-0 overflow-auto', maximized ? 'flex-1' : 'h-[26rem]')}>
          <TranscriptList transcript={transcript} liveText={liveText} />
        </div>
      ) : null}

      {!showTranscript && !unavailable && phase !== 'closed' && session ? (
        <div
          className={cn('min-h-0 flex-1', maximized ? '' : 'h-[26rem]')}
          aria-label="Request terminal output"
        >
          <TerminalSurface
            key={`${session.id}:${reopenKey}`}
            sessionId={session.id}
            disabled={phase !== 'ready'}
            onExit={onExit}
            onMissing={recoverMissing}
            onError={onError}
            onConnection={onConnection}
          />
        </div>
      ) : null}

      {phase === 'closed' && !transcriptView ? (
        <div className="px-3 py-4 text-xs text-zinc-400">
          Terminal closed. The harness conversation is kept; Reopen resumes it.
        </div>
      ) : null}

      {(unavailable || phase === 'busy') && fallback && !transcriptView ? (
        <div className="min-h-0 flex-1 overflow-auto">{fallback}</div>
      ) : null}
    </section>
  );
}
