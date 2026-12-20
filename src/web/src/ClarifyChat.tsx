import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type MouseEvent as ReactMouseEvent,
} from 'react';
import { ApiError, api, describeError, streamNdjson } from './api';
import {
  CHAT_DEFAULT_HEIGHT,
  CHAT_MAX_HEIGHT,
  CHAT_MIN_HEIGHT,
  clampChatHeight,
  readChatLayout,
  saveChatLayout,
  type ChatLayout,
  type ChatView,
} from './chatLayout';
import {
  appendUser,
  applyEvent,
  fromTranscript,
  normalizeToolName,
  type ChatMessage,
} from './chat';
import { useChatRuntime } from './runtime';
import { EMPTY_AGENT_LOG, appendAgentLogEntry, type AgentLogState } from './agentLog';
import {
  acceptClaim,
  claimHead,
  claimWasDelivered,
  clearQueue,
  enqueueBack,
  enqueueFront,
  journalDirectClaim,
  readClaims,
  readQueue,
  releaseClaim,
  settleClaims,
  settleDirectClaims,
} from './queue';
import { Thread } from './Thread';
import type { ClarifyEvent, CommandInfo, Request, TranscriptMsg } from './types';
import { IconButton, cn } from './ui';

interface ClarifyChatProps {
  requestId: string;
  started: boolean;
  commands: CommandInfo[];
  onError: (message: string) => void;
  onRequest?: (request: Request) => void;
  onDone?: () => void;
  /** Called after a successful draft-update tool result (setup wizard). */
  onDraftChanged?: () => void;
  disabled?: boolean;
  placeholder?: string;
  /** Render an inline error banner with a retry that replays the failed call. */
  inlineErrors?: boolean;
  /** Show the Chat/Terminal switch, fullscreen, and desktop resize controls. */
  layoutControls?: boolean;
}

type FailedAttempt =
  | { kind: 'hydrate' }
  | { kind: 'send'; text: string; claimId?: string };

function toolLabel(name: string): string {
  return normalizeToolName(name)
    .replace(/^mcp__aps__/, '')
    .replace(/^aps_/, '')
    .replace(/_/g, ' ');
}

/**
 * One chat per request. React owns the messages and running flag; a live turn is
 * reattached from the NDJSON stream on mount. Composing while a turn runs queues
 * the message, Stop cuts the turn short and clears the queue so the human can
 * interject, and the queue survives a reload. The clear is optimistic: a rejected
 * stop POST still discards the queue and is reported through `onError` and the
 * inline error banner. The queue is claimed from storage under a per-request lock,
 * so two tabs never send the same queued message.
 */
export function ClarifyChat({
  requestId,
  started,
  commands,
  onError,
  onRequest,
  onDone,
  onDraftChanged,
  disabled,
  placeholder,
  inlineErrors,
  layoutControls = false,
}: ClarifyChatProps) {
  const queueKey = `aps-queue:${requestId}`;
  const legacyQueueKey = `sbox-queue:${requestId}`;
  const [messages, setMessages] = useState<ChatMessage[]>([]);
  const [agentLog, setAgentLog] = useState<AgentLogState>(EMPTY_AGENT_LOG);
  const [running, setRunning] = useState(false);
  const [queue, setQueue] = useState<string[]>(() => readQueue(queueKey, legacyQueueKey));
  // Whether the client knows if the server still has a live turn. A queue
  // restored from storage must not drain until a snapshot or a send proves it.
  const [synced, setSynced] = useState(false);
  const syncedRef = useRef(false);
  const [stopping, setStopping] = useState(false);
  const [stopped, setStopped] = useState(false);
  const [reconciling, setReconciling] = useState(false);
  const [inlineError, setInlineError] = useState<string | null>(null);
  const [elapsed, setElapsed] = useState(0);
  const [layout, setLayout] = useState<ChatLayout>(() =>
    layoutControls ? readChatLayout() : { view: 'chat', height: CHAT_DEFAULT_HEIGHT },
  );
  const [fullscreen, setFullscreen] = useState(false);
  const layoutRef = useRef(layout);
  const panelRef = useRef<HTMLDivElement>(null);
  const dragCleanup = useRef<(() => void) | null>(null);
  const failedAttempt = useRef<FailedAttempt | null>(null);
  const toolNames = useRef(new Map<string, string>());
  const runningRef = useRef(false);
  const activeStream = useRef<AbortController | null>(null);
  const drainingRef = useRef(false);
  // Claims this tab is POSTing right now. Settlement skips them so a stray `done`
  // from a previous turn cannot requeue a message that is still on the wire.
  const activeClaimIds = useRef(new Set<string>());

  const onErrorRef = useRef(onError);
  const onRequestRef = useRef(onRequest);
  const onDoneRef = useRef(onDone);
  const onDraftChangedRef = useRef(onDraftChanged);

  // Keep the parent's callbacks current without making them stream-effect
  // dependencies. The refs are only read from stream and event callbacks.
  useEffect(() => {
    onErrorRef.current = onError;
    onRequestRef.current = onRequest;
    onDoneRef.current = onDone;
    onDraftChangedRef.current = onDraftChanged;
  }, [onError, onRequest, onDone, onDraftChanged]);

  // Sibling tabs write the queue too; follow their claims and appends so the
  // banner does not show messages this tab no longer owns.
  useEffect(() => {
    const onStorage = (event: StorageEvent) => {
      if (event.key !== queueKey && event.key !== legacyQueueKey) return;
      setQueue(readQueue(queueKey, legacyQueueKey));
    };
    window.addEventListener('storage', onStorage);
    return () => window.removeEventListener('storage', onStorage);
  }, [queueKey, legacyQueueKey]);

  useEffect(() => {
    layoutRef.current = layout;
  }, [layout]);

  const commitLayout = useCallback(
    (next: ChatLayout) => {
      layoutRef.current = next;
      setLayout(next);
      if (layoutControls) saveChatLayout(next);
    },
    [layoutControls],
  );

  const changeView = useCallback(
    (view: ChatView) => {
      if (layoutRef.current.view === view) return;
      commitLayout({ ...layoutRef.current, view });
    },
    [commitLayout],
  );

  const resetHeight = useCallback(() => {
    commitLayout({ ...layoutRef.current, height: CHAT_DEFAULT_HEIGHT });
  }, [commitLayout]);

  const stopDrag = useCallback(() => {
    dragCleanup.current?.();
    dragCleanup.current = null;
  }, []);

  useEffect(() => () => stopDrag(), [stopDrag]);

  const startResize = useCallback(
    (event: ReactMouseEvent<HTMLDivElement>) => {
      if (!layoutControls) return;
      event.preventDefault();
      stopDrag();
      const startY = event.clientY;
      const startHeight = layoutRef.current.height;
      const onMove = (moveEvent: MouseEvent) => {
        const nextHeight = clampChatHeight(startHeight + (startY - moveEvent.clientY));
        setLayout((current) => {
          const next = { ...current, height: nextHeight };
          layoutRef.current = next;
          return next;
        });
      };
      const onUp = () => {
        stopDrag();
        if (layoutControls) saveChatLayout(layoutRef.current);
      };
      const cleanup = () => {
        window.removeEventListener('mousemove', onMove);
        window.removeEventListener('mouseup', onUp);
      };
      window.addEventListener('mousemove', onMove);
      window.addEventListener('mouseup', onUp);
      dragCleanup.current = cleanup;
    },
    [layoutControls, stopDrag],
  );

  const resizeWithKeyboard = useCallback(
    (event: ReactKeyboardEvent<HTMLDivElement>) => {
      let nextHeight: number;
      if (event.key === 'ArrowUp') nextHeight = layoutRef.current.height + 24;
      else if (event.key === 'ArrowDown') nextHeight = layoutRef.current.height - 24;
      else if (event.key === 'Home') nextHeight = CHAT_MIN_HEIGHT;
      else if (event.key === 'End') nextHeight = CHAT_MAX_HEIGHT;
      else return;
      event.preventDefault();
      commitLayout({ ...layoutRef.current, height: clampChatHeight(nextHeight) });
    },
    [commitLayout],
  );

  // Fullscreen is session-only. Save the exact body overflow and focus target so
  // leaving the mode puts the page back where it was.
  useEffect(() => {
    if (!fullscreen) return;
    const previousOverflow = document.body.style.overflow;
    const previousFocus =
      document.activeElement instanceof HTMLElement ? document.activeElement : null;
    document.body.style.overflow = 'hidden';
    panelRef.current?.focus();
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      event.preventDefault();
      setFullscreen(false);
    };
    window.addEventListener('keydown', onKeyDown);
    return () => {
      window.removeEventListener('keydown', onKeyDown);
      document.body.style.overflow = previousOverflow;
      if (previousFocus?.isConnected) previousFocus.focus();
    };
  }, [fullscreen]);

  const setBusy = useCallback((value: boolean) => {
    runningRef.current = value;
    if (value) setElapsed(0);
    setRunning(value);
  }, []);

  /** Record that the client knows whether a turn is live on the server. */
  const markSynced = useCallback(() => {
    if (syncedRef.current) return;
    syncedRef.current = true;
    setSynced(true);
  }, []);

  /** Drop claims the snapshot already proves delivered, e.g. while a turn is live. */
  const dropDeliveredClaims = useCallback(
    async (transcript: TranscriptMsg[]) => {
      for (const claim of readClaims(queueKey)) {
        if (activeClaimIds.current.has(claim.id)) continue;
        if (claimWasDelivered(claim, transcript)) await acceptClaim(queueKey, claim.id);
      }
    },
    [queueKey],
  );

  /** Prove or requeue every unsettled queue claim; used once no turn is live. */
  const settleRecoveredClaims = useCallback(
    async (transcript: TranscriptMsg[]) => {
      if (readClaims(queueKey).length === 0) return;
      setQueue(await settleClaims(queueKey, transcript));
    },
    [queueKey],
  );

  /** Prove or requeue direct sends a previous tab left in flight. */
  const settleRecoveredDirectClaims = useCallback(
    async (transcript: TranscriptMsg[]) => {
      if (readClaims(queueKey).length === 0) return;
      setQueue(await settleDirectClaims(queueKey, transcript, activeClaimIds.current));
    },
    [queueKey],
  );

  /** After done, hold the drain gate until recovered claims are back in the queue. */
  const settleAfterDone = useCallback(
    (transcript: TranscriptMsg[]) => {
      if (readClaims(queueKey).length === 0) return;
      setReconciling(true);
      void (async () => {
        await settleRecoveredClaims(transcript);
        await settleRecoveredDirectClaims(transcript);
      })().finally(() => setReconciling(false));
    },
    [queueKey, settleRecoveredClaims, settleRecoveredDirectClaims],
  );

  const handleEvent = useCallback(
    (event: ClarifyEvent) => {
      if (event.t === 'agent_log') {
        // Raw CLI lines stay out of ChatMessage[] and only feed the live view.
        setAgentLog((current) => appendAgentLogEntry(current, event));
        return;
      }
      if (event.t === 'done') {
        setMessages(fromTranscript(event.transcript));
        setAgentLog(EMPTY_AGENT_LOG);
        if (event.request) onRequestRef.current?.(event.request);
        onDoneRef.current?.();
        setBusy(false);
        setStopping(false);
        setInlineError(null);
        failedAttempt.current = null;
        settleAfterDone(event.transcript);
        return;
      }
      if (event.t === 'paused') {
        // A cap stop clears the client queue like a stop: draining it while
        // paused would only produce a burst of spend_cap refusals. Clear the
        // mirror at once and persist behind the lock; done may arrive next.
        setQueue([]);
        void clearQueue(queueKey).then(setQueue);
      }
      if (event.t === 'error') onErrorRef.current(event.message);
      if (event.t === 'tool') toolNames.current.set(event.id, event.name);
      if (event.t === 'tool_result') {
        const name = toolNames.current.get(event.id) ?? '';
        if (!event.isError && name.includes('update_cell_draft')) {
          onDraftChangedRef.current?.();
        }
      }
      setMessages((current) => applyEvent(current, event));
    },
    [queueKey, setBusy, settleAfterDone],
  );

  const hydrate = useCallback(async () => {
    const controller = new AbortController();
    activeStream.current?.abort();
    activeStream.current = controller;
    setAgentLog(EMPTY_AGENT_LOG);
    // Do not drain while this snapshot is in flight: a 409 requeue would
    // otherwise re-send into the same turn before we reattach.
    syncedRef.current = false;
    setSynced(false);
    try {
      const state = await api.getClarify(requestId, controller.signal);
      if (controller.signal.aborted) return;
      const transcript = state.transcript ?? [];
      if (state.active) {
        await dropDeliveredClaims(transcript);
      } else {
        await settleRecoveredClaims(transcript);
        await settleRecoveredDirectClaims(transcript);
      }
      if (controller.signal.aborted) return;
      markSynced();
      setInlineError(null);
      failedAttempt.current = null;
      setMessages(fromTranscript(transcript));
      if (state.active) {
        setBusy(true);
        await api.streamClarify(requestId, handleEvent, controller.signal);
      }
    } catch (error) {
      if (!controller.signal.aborted) {
        const message = describeError(error);
        failedAttempt.current = { kind: 'hydrate' };
        setInlineError(message);
        onErrorRef.current(message);
      }
    } finally {
      if (activeStream.current === controller) activeStream.current = null;
      if (!controller.signal.aborted) {
        setBusy(false);
        setStopping(false);
      }
    }
  }, [
    requestId,
    handleEvent,
    setBusy,
    markSynced,
    dropDeliveredClaims,
    settleRecoveredClaims,
    settleRecoveredDirectClaims,
  ]);

  useEffect(() => {
    // Always read the snapshot: a live turn can exist even if the request row
    // has not flipped `clarifyStarted` yet.
    void (async () => {
      await hydrate();
    })();
  }, [hydrate, started]);

  useEffect(() => () => activeStream.current?.abort(), []);

  const sendText = useCallback(
    async (raw: string, retry = false, claimId?: string) => {
      const text = raw.trim();
      if (text === '') {
        if (claimId) void acceptClaim(queueKey, claimId);
        return;
      }
      const controller = new AbortController();
      activeStream.current?.abort();
      activeStream.current = controller;
      setStopped(false);
      setInlineError(null);
      failedAttempt.current = null;
      if (!retry) setMessages((current) => appendUser(current, text));
      setBusy(true);
      let received = false;
      let effectiveClaimId = claimId;
      try {
        // A direct composer send has no claim yet; journal one before the POST so a
        // tab close from here on can be recovered on the next mount. A queue drain
        // and a Retry that still owns a claim reuse the id instead of adding one.
        const sendClaimId = effectiveClaimId ?? (await journalDirectClaim(queueKey, text)).id;
        effectiveClaimId = sendClaimId;
        activeClaimIds.current.add(sendClaimId);
        await streamNdjson(
          `/api/requests/${encodeURIComponent(requestId)}/clarify/send`,
          (event) => {
            if (!received) {
              received = true;
              void acceptClaim(queueKey, sendClaimId);
            }
            handleEvent(event);
          },
          { method: 'POST', body: JSON.stringify({ text }), signal: controller.signal },
        );
        await acceptClaim(queueKey, sendClaimId);
        setInlineError(null);
        failedAttempt.current = null;
        markSynced();
      } catch (error) {
        if (!controller.signal.aborted) {
          if (error instanceof ApiError && error.status === 409 && error.code === 'turn_active') {
            // A turn started after our snapshot. Keep the text and reattach so
            // it drains once that turn ends instead of being dropped server-side.
            // Requeue before hydrating: hydrate clears `synced`, which holds the
            // queue until the reattach snapshot proves whether a turn is live.
            const released = effectiveClaimId
              ? await releaseClaim(queueKey, effectiveClaimId)
              : [];
            const next = released[0] === text ? released : await enqueueFront(queueKey, text);
            setQueue(next);
            void hydrate();
            return;
          }
          const definitive = error instanceof ApiError && error.status >= 400 && error.status < 500;
          if (effectiveClaimId && definitive) await acceptClaim(queueKey, effectiveClaimId);
          const message = describeError(error);
          // A failure after events were received may already have started the
          // turn on the server; reattach instead of sending the text twice.
          failedAttempt.current = received
            ? { kind: 'hydrate' }
            : definitive
              ? { kind: 'send', text }
              : { kind: 'send', text, claimId: effectiveClaimId };
          setInlineError(message);
          onErrorRef.current(message);
        }
      } finally {
        if (effectiveClaimId) activeClaimIds.current.delete(effectiveClaimId);
        if (activeStream.current === controller) activeStream.current = null;
        if (!controller.signal.aborted) {
          setBusy(false);
          setStopping(false);
        }
      }
    },
    [requestId, handleEvent, setBusy, hydrate, markSynced, queueKey],
  );

  const retry = useCallback(() => {
    const failed = failedAttempt.current;
    setInlineError(null);
    if (failed?.kind === 'send') {
      void sendText(failed.text, true, failed.claimId);
      return;
    }
    failedAttempt.current = null;
    void hydrate();
  }, [hydrate, sendText]);

  const submit = useCallback(
    async (raw: string) => {
      const text = raw.trim();
      if (text === '' || !started || disabled) return;
      if (runningRef.current) {
        setQueue(await enqueueBack(queueKey, text));
        return;
      }
      await sendText(text);
    },
    [started, disabled, sendText, queueKey],
  );

  // Drain one queued message once the server confirms no turn is running.
  // `synced` is cleared while a snapshot is in flight and after a 409 requeue,
  // so a restored queue cannot be pushed into a turn we have not reattached to.
  // The item is claimed from storage under a cross-tab lock, so a second tab
  // sees it removed instead of sending it again.
  useEffect(() => {
    if (
      !synced ||
      !syncedRef.current ||
      running ||
      runningRef.current ||
      !started ||
      disabled ||
      queue.length === 0 ||
      reconciling ||
      drainingRef.current
    ) {
      return;
    }
    drainingRef.current = true;
    void (async () => {
      try {
        const claim = await claimHead(queueKey);
        setQueue(readQueue(queueKey, legacyQueueKey));
        if (claim !== null) void sendText(claim.text, false, claim.id);
      } finally {
        drainingRef.current = false;
      }
    })();
  }, [
    synced,
    running,
    started,
    disabled,
    queue,
    reconciling,
    sendText,
    queueKey,
    legacyQueueKey,
  ]);

  const stop = useCallback(async () => {
    if (!runningRef.current) return;
    setQueue([]);
    setStopping(true);
    void clearQueue(queueKey).then(setQueue);
    try {
      await api.stopClarify(requestId);
      setStopped(true);
    } catch (error) {
      const message = describeError(error);
      setInlineError(message);
      onErrorRef.current(message);
      setStopping(false);
    }
  }, [requestId, queueKey]);

  // If the child refuses to die, do not leave the composer stuck forever.
  useEffect(() => {
    if (!stopping) return;
    const timer = window.setTimeout(() => {
      setBusy(false);
      setStopping(false);
    }, 4_000);
    return () => window.clearTimeout(timer);
  }, [stopping, setBusy]);

  useEffect(() => {
    if (!running) return;
    const startedAt = Date.now();
    const timer = window.setInterval(() => {
      setElapsed(Math.floor((Date.now() - startedAt) / 1000));
    }, 1_000);
    return () => window.clearInterval(timer);
  }, [running]);

  const lastTool = useMemo(() => {
    for (let messageIndex = messages.length - 1; messageIndex >= 0; messageIndex -= 1) {
      const parts = messages[messageIndex]?.parts ?? [];
      for (let partIndex = parts.length - 1; partIndex >= 0; partIndex -= 1) {
        const part = parts[partIndex];
        if (part?.type === 'tool') return part.name;
      }
    }
    return null;
  }, [messages]);

  const runtime = useChatRuntime({
    messages,
    running,
    disabled: !started || disabled,
    onNew: submit,
  });

  return (
    <div
      ref={panelRef}
      tabIndex={-1}
      data-testid="chat-panel"
      data-view={layout.view}
      data-fullscreen={fullscreen ? 'true' : 'false'}
      data-height={layout.height}
      style={layoutControls && !fullscreen ? { height: layout.height } : undefined}
      className={cn(
        'flex min-h-0 flex-col outline-none',
        fullscreen
          ? 'fixed inset-0 z-40 overscroll-contain bg-zinc-950'
          : layoutControls
            ? 'h-full max-md:!h-full'
            : 'h-full',
      )}
    >
      {layoutControls ? (
        <>
          <div
            role="separator"
            aria-orientation="horizontal"
            aria-label="Resize chat panel"
            aria-valuemin={CHAT_MIN_HEIGHT}
            aria-valuemax={CHAT_MAX_HEIGHT}
            aria-valuenow={layout.height}
            tabIndex={0}
            data-testid="chat-resize-handle"
            onMouseDown={startResize}
            onKeyDown={resizeWithKeyboard}
            onDoubleClick={resetHeight}
            className="group hidden h-2 cursor-row-resize items-center justify-center border-b border-zinc-800 bg-zinc-950 md:flex"
          >
            <span className="h-0.5 w-10 rounded bg-zinc-700 group-hover:bg-zinc-500" />
          </div>
          <div className="flex items-center gap-1 border-b border-zinc-800 px-2 py-1">
            <div
              role="group"
              aria-label="Chat view"
              data-testid="chat-view-toggle"
              className="flex rounded-md border border-zinc-800 p-0.5"
            >
              {(['chat', 'terminal', 'agent'] as const).map((view) => (
                <button
                  key={view}
                  type="button"
                  aria-pressed={layout.view === view}
                  onClick={() => changeView(view)}
                  className={cn(
                    'rounded px-2 py-0.5 text-[11px] transition-colors',
                    layout.view === view
                      ? 'bg-zinc-800 text-zinc-100'
                      : 'text-zinc-500 hover:text-zinc-300',
                  )}
                >
                  {view === 'chat' ? 'Chat' : view === 'terminal' ? 'Terminal' : 'Agent log'}
                </button>
              ))}
            </div>
            <span className="flex-1" />
            <IconButton
              label={fullscreen ? 'Exit fullscreen chat' : 'Enter fullscreen chat'}
              aria-pressed={fullscreen}
              data-testid="chat-fullscreen"
              onClick={() => setFullscreen((value) => !value)}
            >
              {fullscreen ? '⤡' : '⤢'}
            </IconButton>
            <IconButton
              label="Reset chat size"
              data-testid="chat-reset-size"
              onClick={resetHeight}
            >
              ↺
            </IconButton>
          </div>
        </>
      ) : null}
      {inlineErrors && inlineError ? (
        <div
          role="alert"
          className="flex items-start justify-between gap-2 border-b border-red-900/60 bg-red-950/30 px-3 py-1.5 text-[11px] text-red-300"
        >
          <span className="min-w-0 break-words">{inlineError}</span>
          <button
            type="button"
            className="shrink-0 rounded border border-red-800 px-2 py-0.5 text-[11px] text-red-200 hover:border-red-500 hover:text-white disabled:opacity-40"
            onClick={retry}
            disabled={running}
          >
            Retry
          </button>
        </div>
      ) : null}
      {running ? (
        <div className="flex items-center justify-between gap-2 border-b border-zinc-800 px-3 py-1">
          <span className="flex items-center gap-2 text-[11px] text-blue-400">
            <span className="h-1.5 w-1.5 animate-pulse rounded-full bg-blue-400" />
            {stopping
              ? 'Stopping…'
              : `Agent is working…${elapsed > 0 ? ` ${elapsed}s` : ''}${
                  lastTool ? ` · ${toolLabel(lastTool)}` : ''
                }`}
          </span>
          <button
            type="button"
            onClick={() => void stop()}
            disabled={stopping}
            className="rounded border border-zinc-700 px-2 py-0.5 text-[11px] text-zinc-300 transition-colors hover:border-zinc-500 hover:text-white disabled:opacity-40"
          >
            {stopping ? 'Stopping…' : 'Stop'}
          </button>
        </div>
      ) : null}

      {queue.length > 0 ? (
        <div className="border-b border-zinc-800 px-3 py-1 text-[11px] text-amber-300">
          <div className="flex items-center justify-between gap-2">
            <span>
              {queue.length} queued
            </span>
            <button
              type="button"
              className="text-zinc-500 hover:text-zinc-300"
              onClick={() => {
                setQueue([]);
                void clearQueue(queueKey).then(setQueue);
              }}
            >
              Clear
            </button>
          </div>
          <ul className="mt-0.5 space-y-0.5">
            {queue.map((item, index) => (
              <li key={`${index}-${item.slice(0, 12)}`} className="truncate text-zinc-500">
                {item}
              </li>
            ))}
          </ul>
        </div>
      ) : null}

      {stopped && !running ? (
        <div className="border-b border-amber-900/40 bg-amber-950/20 px-3 py-1 text-[11px] text-amber-300">
          Stopped. You can interject.
        </div>
      ) : null}

      <div className="min-h-0 flex-1">
        <Thread
          runtime={runtime}
          messages={messages}
          agentLog={agentLog}
          view={layout.view}
          commands={commands}
          onSend={submit}
          disabled={!started || disabled}
          placeholder={
            !started ? 'Start clarify to chat.' : running ? 'Queue a message…' : placeholder
          }
        />
      </div>
    </div>
  );
}
