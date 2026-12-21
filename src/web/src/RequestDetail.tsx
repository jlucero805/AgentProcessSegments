import { useCallback, useEffect, useMemo, useRef, useState, type CSSProperties } from 'react';
import { api, describeError, streamNdjson } from './api';
import { ClarifyChat } from './ClarifyChat';
import { PanelResizeHandle } from './PanelResizeHandle';
import { RequestHarnessTerminal } from './RequestHarnessTerminal';
import { TranscriptList } from './TranscriptList';
import {
  formFromRequest,
  mergeFormFromRequest,
  patchFromForm,
  type RequestFormField,
  type RequestFormState,
} from './requestForm';
import { usePanelSize } from './panelSize';
import { mergeSlashCommands } from './slash';
import {
  formatCacheHitRate,
  formatCachePair,
  formatCost,
  formatTokens,
} from './usageFormat';
import {
  EFFORT_LEVELS,
  HARNESS_IDS,
  HARNESS_LABELS,
  isTerminal,
  STATE_LABELS,
  type CommandInfo,
  type HarnessId,
  type ModelOption,
  type Request,
  type State,
  type TranscriptMsg,
  type UsageResponse,
} from './types';
import {
  Badge,
  Button,
  Card,
  Checkbox,
  Field,
  IconButton,
  Input,
  SectionTitle,
  Select,
  Spinner,
  Textarea,
  cn,
} from './ui';
import type { CellsFeed } from './useCells';

interface RequestDetailProps {
  id: string;
  onClose: () => void;
  onError: (message: string) => void;
  onChanged?: () => void;
  cellsFeed: CellsFeed;
}

/**
 * How often an open drawer re-reads its request row while the request is not
 * terminal. A master turn bumps `updatedAt` at both edges, so this is what
 * turns a turn the browser did not start into a visible transcript.
 */
export const REQUEST_ROW_POLL_MS = 5_000;

const STATE_TONES: Record<State, 'purple' | 'blue' | 'amber' | 'green' | 'red' | 'neutral'> = {
  clarify: 'purple',
  dispatch: 'blue',
  review: 'amber',
  merge: 'blue',
  finalize: 'green',
  done: 'green',
  dropped: 'red',
};

/** Bump the load generation for one request id and return the new value. */
function nextGeneration(generations: Map<string, number>, requestId: string): number {
  const next = (generations.get(requestId) ?? 0) + 1;
  generations.set(requestId, next);
  return next;
}

/** A response may land only for the card on screen and only if it is the newest for it. */
function isCurrentLoad(
  shownId: string,
  requestId: string,
  generations: Map<string, number>,
  generation: number,
): boolean {
  return shownId === requestId && generations.get(requestId) === generation;
}

/** Right-side request drawer: editable fields, workflow actions, chat, and digest. */
export function RequestDetail({ id, onClose, onError, onChanged, cellsFeed }: RequestDetailProps) {
  const drawerSize = usePanelSize({
    axis: 'x',
    storageKey: 'aps-layout:request-width',
    defaultSize: 736,
    min: 360,
    max: () => Math.max(420, window.innerWidth - 80),
    invert: true,
  });
  const [request, setRequest] = useState<Request | null>(null);
  const [form, setForm] = useState<RequestFormState | null>(null);
  const [models, setModels] = useState<ModelOption[]>([]);
  const [efforts, setEfforts] = useState<readonly string[]>(EFFORT_LEVELS);
  const [harness, setHarness] = useState<HarnessId | null>(null);
  const [supportsEffort, setSupportsEffort] = useState(true);
  const [commands, setCommands] = useState<CommandInfo[]>([]);
  const [transcript, setTranscript] = useState<TranscriptMsg[]>([]);
  // The running turn's assistant text. Kept apart from `transcript` so a
  // refresh cannot interleave with a half-written message.
  const [liveText, setLiveText] = useState('');
  const [usage, setUsage] = useState<UsageResponse | null>(null);
  const [digest, setDigest] = useState('');
  // Fields the operator changed since the request loaded or was last saved.
  // Kept in refs so stream/action callbacks always read the latest edits.
  const dirtyFields = useRef(new Set<RequestFormField>());
  const digestDirty = useRef(false);
  const [pending, setPending] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [streamText, setStreamText] = useState('');
  const [maximized, setMaximized] = useState(false);
  const [saved, setSaved] = useState(false);
  const [visitEpoch, setVisitEpoch] = useState(0);
  const [usageRequestId, setUsageRequestId] = useState<string | null>(null);
  // Reload trigger for usage finished outside its loader, so only the effect
  // below calls it instead of every action handler.
  const [usageRefreshToken, setUsageRefreshToken] = useState(0);
  // A workflow stream outlives the click that started it. Bump the token when
  // the drawer moves to another request or unmounts so its events go inert.
  const streamToken = useRef(0);
  // Stream handlers compare the mutation token captured before they start.
  // Legacy chat callbacks are recreated per render, so they carry the render's
  // visit epoch and compare it to this ref; an A -> B -> A switch cannot let an
  // earlier visit's callback through on id equality alone.
  const visitEpochRef = useRef(0);
  useEffect(() => {
    visitEpochRef.current = visitEpoch;
  }, [visitEpoch]);
  useEffect(() => {
    streamToken.current += 1;
    dirtyFields.current.clear();
    digestDirty.current = false;
  }, [id]);
  useEffect(
    () => () => {
      streamToken.current += 1;
      visitEpochRef.current += 1;
    },
    [],
  );

  // This drawer is mounted once and re-pointed by the `id` prop. Track the
  // committed prop so a response for a card the operator already left cannot
  // replace the current one, and number loads per request so only the newest
  // response for a card wins.
  const shownId = useRef(id);
  useEffect(() => {
    shownId.current = id;
  }, [id]);
  /** A late response may apply only to the card and visit that started it. */
  const isCurrentVisit = (token: number, requestId: string): boolean =>
    token === visitEpochRef.current && shownId.current === requestId;
  const loadGeneration = useRef(new Map<string, number>());
  const usageGeneration = useRef(new Map<string, number>());

  // The row poll and the follow stream compare against the newest values
  // without re-creating their timers, so mirror the pieces they read.
  const shownRow = useRef<Request | null>(null);
  useEffect(() => {
    shownRow.current = request;
  }, [request]);
  const busyRef = useRef<string | null>(null);
  useEffect(() => {
    busyRef.current = busy;
  }, [busy]);
  const following = useRef<AbortController | null>(null);
  const settling = useRef(false);
  // The row a finished turn settled to, so the poll does not read the same
  // thread twice after the stream already delivered its `done`.
  const settledRow = useRef(0);
  // The follow stream outlives the render that opened it, so keep the drawer's
  // callbacks reachable without making them effect dependencies.
  const onChangedRef = useRef(onChanged);
  useEffect(() => {
    onChangedRef.current = onChanged;
  }, [onChanged]);
  const onErrorRef = useRef(onError);
  useEffect(() => {
    onErrorRef.current = onError;
  }, [onError]);

  // A first harness-terminal ensure creates the worktree on the server, so the
  // row this drawer cached can lose that branch twice: it was read before the
  // worktree existed, and a load already in flight resolves with the same null
  // snapshot afterwards. Remember every branch a status response reported and
  // fill it back in whenever a row lands without one. Keyed by request id so a
  // card switch cannot borrow another row's branch.
  const learnedBranch = useRef(new Map<string, string>());
  const withLearnedBranch = useCallback((row: Request): Request => {
    if (row.branch?.trim()) return row;
    const learned = learnedBranch.current.get(row.id);
    return learned ? { ...row, branch: learned } : row;
  }, []);

  // Adopt a row returned by a workflow action or callback without discarding
  // edits the operator has not saved. Presentation always follows the row and
  // clean fields take server changes (for example a master `update_request`).
  const adoptUpdatedRequest = useCallback((updated: Request) => {
    setRequest(updated);
    setForm((current) =>
      current ? mergeFormFromRequest(current, dirtyFields.current, updated) : current,
    );
  }, []);

  // Model discovery and its harness hint have no request id of their own, so a
  // switch starts that state clean instead of letting the previous card's
  // adapter survive the repaint.
  const [discoveryId, setDiscoveryId] = useState(id);
  if (discoveryId !== id) {
    setDiscoveryId(id);
    setVisitEpoch((epoch) => epoch + 1);
    setModels([]);
    setEfforts(EFFORT_LEVELS);
    setHarness(null);
    setSupportsEffort(true);
    setLiveText('');
    setPending(null);
    setBusy(null);
    setStreamText('');
    setSaved(false);
  }

  // A row fetched for another card must not render here, even for the tick
  // between the switch and the new card's load landing.
  const stale = request !== null && request.id !== id;

  const load = useCallback(async () => {
    const generation = nextGeneration(loadGeneration.current, id);
    try {
      // Read the row and its thread together so the new card can never paint
      // beside the previous card's transcript.
      const [found, clarify, commandList, skillList] = await Promise.all([
        api.getRequest(id),
        api.getClarify(id).catch(() => ({ started: false, transcript: [] as TranscriptMsg[] })),
        api.getCommands().catch(() => [] as CommandInfo[]),
        api.getSkills(id).catch(() => []),
      ]);
      if (!isCurrentLoad(shownId.current, id, loadGeneration.current, generation)) return;
      setRequest(withLearnedBranch(found));
      dirtyFields.current.clear();
      digestDirty.current = false;
      setForm(formFromRequest(found));
      setDigest(found.digest ?? '');
      setTranscript(clarify.transcript);
      setCommands(mergeSlashCommands(commandList, skillList));
    } catch (error) {
      if (isCurrentLoad(shownId.current, id, loadGeneration.current, generation)) {
        onError(describeError(error));
      }
    }
  }, [id, onError, withLearnedBranch]);

  useEffect(() => {
    void (async () => {
      await load();
    })();
  }, [load]);

  // A turn the browser did not start owns the conversation too. Read the saved
  // thread once it is over: the row poll calls this for a turn that began and
  // ended between two ticks, and the follow stream calls it when the turn was
  // already finished by the time we attached.
  const settleTranscript = useCallback(async () => {
    if (settling.current || shownId.current !== id) return;
    const generation = nextGeneration(loadGeneration.current, id);
    settling.current = true;
    try {
      const clarify = await api.getClarify(id);
      if (!isCurrentLoad(shownId.current, id, loadGeneration.current, generation)) return;
      setTranscript(clarify.transcript);
      setLiveText('');
    } catch {
      // Supplementary: the next load or turn replaces the thread anyway.
    } finally {
      settling.current = false;
    }
  }, [id]);

  // A workflow stream that ends without `done` may still have changed the row
  // or saved thread server-side. Refresh only the read-only presentation, like
  // the row poll, so reseeding the editable form or digest cannot discard
  // unsaved edits. The caller passes the stream token so an unmount or card
  // switch mid-read drops the response, and the load generation makes a newer
  // read or workflow stream win over this one.
  const resyncAfterStream = useCallback(
    async (token: number) => {
      const generation = nextGeneration(loadGeneration.current, id);
      const [rowResult, clarifyResult] = await Promise.allSettled([
        api.getRequest(id),
        api.getClarify(id),
      ]);
      if (
        token !== streamToken.current ||
        !isCurrentLoad(shownId.current, id, loadGeneration.current, generation)
      ) {
        return;
      }
      if (rowResult.status === 'fulfilled') {
        const row = rowResult.value;
        if (row.id === id) {
          setRequest((current) =>
            current && current.id === id && current.updatedAt > row.updatedAt
              ? current
              : withLearnedBranch(row),
          );
        }
      } else {
        onError(describeError(rowResult.reason));
      }
      if (clarifyResult.status === 'fulfilled') {
        setTranscript(clarifyResult.value.transcript);
      }
    },
    [id, onError, withLearnedBranch],
  );

  const liveTurn =
    request !== null &&
    request.id === id &&
    !isTerminal(request.state) &&
    request.agentStatus === 'working';

  // Follow the running turn over the same NDJSON stream the composer uses. The
  // server attaches to any live turn and replays it from the start, so a drawer
  // opened mid-turn still sees the whole turn; its `done` carries the finished
  // transcript. `{ active: false }` has no `t`, so it only ends the stream and
  // the settle read below picks the thread up.
  useEffect(() => {
    if (!liveTurn || busy !== null) return;
    const controller = new AbortController();
    const token = streamToken.current;
    following.current = controller;
    let sawDone = false;
    void api
      .streamClarify(
        id,
        (event) => {
          if (token !== streamToken.current || shownId.current !== id) return;
          if (event.t === 'done') {
            sawDone = true;
            settledRow.current = event.request?.updatedAt ?? 0;
            setLiveText('');
            if (event.request) setRequest(withLearnedBranch(event.request));
            setTranscript(event.transcript);
            setUsageRefreshToken((value) => value + 1);
            onChangedRef.current?.();
            return;
          }
          if (event.t === 'text') setLiveText((current) => current + event.text);
          else if (event.t === 'error') onErrorRef.current(event.message);
        },
        controller.signal,
      )
      .catch(() => {
        // An aborted or broken follow stream is not a failure to report.
      })
      .finally(() => {
        if (following.current === controller) following.current = null;
        if (!sawDone && token === streamToken.current && shownId.current === id) {
          void settleTranscript();
        }
      });
    return () => {
      controller.abort();
      if (following.current === controller) following.current = null;
    };
  }, [liveTurn, busy, id, settleTranscript, withLearnedBranch]);

  // Read the row while the drawer is open so a turn started elsewhere becomes
  // visible here. Only the read-only presentation is patched: `load` owns the
  // form and the digest, and reseeding them would discard unsaved edits.
  const pollRow = useCallback(async () => {
    if (busyRef.current !== null || document.hidden || shownId.current !== id) return;
    const previous = shownRow.current;
    if (!previous || previous.id !== id || isTerminal(previous.state)) return;
    let next: Request;
    try {
      next = await api.getRequest(id);
    } catch {
      // Keep the last row; the next tick retries.
      return;
    }
    if (shownId.current !== id || next.id !== id) return;
    const current = shownRow.current;
    if (!current || current.id !== id) return;
    if (next.updatedAt <= current.updatedAt) return;
    setRequest(withLearnedBranch(next));
    // A turn that started and ended between two ticks leaves no stream behind,
    // so settle its thread from the saved copy. A turn that is still running is
    // handled by the follow effect above.
    if (next.agentStatus === 'working' || next.updatedAt === settledRow.current) return;
    settledRow.current = next.updatedAt;
    setUsageRefreshToken((value) => value + 1);
    void settleTranscript();
  }, [id, settleTranscript, withLearnedBranch]);

  const polling = request !== null && request.id === id && !isTerminal(request.state);

  useEffect(() => {
    if (!polling) return;
    const timer = window.setInterval(() => {
      void pollRow();
    }, REQUEST_ROW_POLL_MS);
    // A hidden tab does no work; coming back reads the row at once instead of
    // waiting out the rest of the interval.
    const onVisibility = () => {
      if (!document.hidden) void pollRow();
    };
    document.addEventListener('visibilitychange', onVisibility);
    return () => {
      window.clearInterval(timer);
      document.removeEventListener('visibilitychange', onVisibility);
    };
  }, [polling, pollRow]);

  // The first terminal ensure can store the request branch after this drawer
  // loaded its row. Patch only that field: reloading would restore `form` and
  // silently discard edits the operator has not saved yet. Remember the value
  // as well, so a row read that started before the worktree existed cannot
  // clear the branch again when it lands afterwards.
  const applyTerminalBranch = useCallback(
    (next: string | null) => {
      const value = next?.trim() ?? '';
      if (!value) return;
      learnedBranch.current.set(id, value);
      setRequest((current) =>
        current && current.id === id && current.branch !== value
          ? { ...current, branch: value }
          : current,
      );
    },
    [id],
  );

  const loadUsage = useCallback(async () => {
    const generation = nextGeneration(usageGeneration.current, id);
    try {
      const result = await api.getUsage({ requestId: id });
      if (!isCurrentLoad(shownId.current, id, usageGeneration.current, generation)) return;
      setUsage(result);
      setUsageRequestId(id);
    } catch {
      if (!isCurrentLoad(shownId.current, id, usageGeneration.current, generation)) return;
      // Usage is supplementary; a failed card must not break the request drawer.
      setUsage(null);
      setUsageRequestId(null);
    }
  }, [id]);

  useEffect(() => {
    void (async () => {
      await loadUsage();
    })();
  }, [loadUsage, usageRefreshToken]);

  useEffect(() => {
    api.markSeen(id).catch(() => {});
  }, [id]);

  // The request override wins, then its cell, then the brain default. Follow a
  // harness/cell change and clear a model id that the new adapter does not
  // advertise. The first load keeps the request's explicit model even when a
  // probe falls back to a partial list.
  const modelContextRef = useRef<string | null | undefined>(undefined);
  useEffect(() => {
    modelContextRef.current = undefined;
  }, [id]);
  const formReady = form !== null && !stale;
  const selectedCell = form?.cellId
    ? cellsFeed.cells.find((candidate) => candidate.id === form.cellId)
    : undefined;
  // The server detaches requests when a cell is deleted. A drawer open across
  // that delete must show Unassigned and must not save the missing id back.
  const missingFormCell = cellsFeed.loaded && Boolean(form?.cellId) && !selectedCell;
  const cellId = missingFormCell ? '' : (form?.cellId ?? '');
  const requestHarness = form?.harness ?? '';
  useEffect(() => {
    if (!formReady) return;
    const context = `${requestHarness}|${cellId}`;
    const previous = modelContextRef.current;
    modelContextRef.current = context;
    let cancelled = false;
    api
      .getModels(
        false,
        requestHarness ? (requestHarness as HarnessId) : undefined,
        requestHarness ? undefined : cellId || undefined,
      )
      .then((result) => {
        if (cancelled) return;
        const options = Array.isArray(result.models) ? result.models : [];
        setModels(options);
        setEfforts(
          Array.isArray(result.effortLevels) && result.effortLevels.length > 0
            ? result.effortLevels
            : EFFORT_LEVELS,
        );
        setHarness(result.harness ?? null);
        setSupportsEffort(result.supportsEffort !== false);
        setForm((current) => {
          if (!current || previous == null || !current.model) return current;
          const previousHarness = previous.split('|')[0] ?? '';
          if (previousHarness !== requestHarness) return { ...current, model: '' };
          if (previous !== context && !options.some((option) => option.id === current.model)) {
            return { ...current, model: '' };
          }
          return current;
        });
      })
      .catch(() => {
        // Model discovery is optional.
      });
    return () => {
      cancelled = true;
    };
  }, [formReady, requestHarness, cellId]);

  const set = <K extends keyof RequestFormState>(key: K, value: RequestFormState[K]) => {
    dirtyFields.current.add(key);
    if (key === 'harness' && form && value !== form.harness) dirtyFields.current.add('model');
    setForm((current) => {
      if (!current) return current;
      const next = { ...current, [key]: value };
      if (key === 'harness' && value !== current.harness) next.model = '';
      return next;
    });
    setSaved(false);
  };

  async function save() {
    if (!form || stale) return;
    const token = visitEpochRef.current;
    setBusy('save');
    try {
      const saveForm = missingFormCell ? { ...form, cellId: '' } : form;
      const updated = await api.patchRequest(id, patchFromForm(saveForm, digest));
      if (isCurrentVisit(token, id)) {
        setRequest(updated);
        dirtyFields.current.clear();
        digestDirty.current = false;
        setForm(formFromRequest(updated));
        setDigest(updated.digest ?? '');
        setSaved(true);
      }
      onChanged?.();
    } catch (error) {
      if (isCurrentVisit(token, id)) onError(describeError(error));
    } finally {
      if (isCurrentVisit(token, id)) setBusy(null);
    }
  }

  async function runStream(path: string, key: string) {
    const token = streamToken.current;
    const superseded = () => token !== streamToken.current || shownId.current !== id;
    // A new workflow action supersedes any earlier stream resync still in flight.
    nextGeneration(loadGeneration.current, id);
    setBusy(key);
    setPending(null);
    setStreamText('');
    setLiveText('');
    let sawDone = false;
    try {
      await streamNdjson(
        path,
        (event) => {
          if (event.t === 'done') {
            sawDone = true;
            // A completion may have changed server-side state even if the
            // drawer moved on, so the shell still refreshes its feeds.
            if (!superseded()) {
              if (event.request) adoptUpdatedRequest(event.request);
              setTranscript(event.transcript);
              setUsageRefreshToken((value) => value + 1);
              if (key === 'finalize') {
                const text = event.transcript
                  .filter((message) => message.role === 'agent' && message.kind === 'text')
                  .map((message) => message.text)
                  .join('\n\n')
                  .trim();
                if (text && !digestDirty.current) setDigest(text);
              }
            }
            onChanged?.();
            return;
          }
          if (superseded()) return;
          if (event.t === 'text') setStreamText((current) => current + event.text);
          else if (event.t === 'error') onError(event.message);
        },
        { method: 'POST' },
      );
    } catch (error) {
      if (!superseded()) onError(describeError(error));
    } finally {
      // On a clean `done` the event already carried fresh row data. A stream
      // that ends early or fails may have changed state server-side, so refresh
      // the read-only row and thread then without reseeding editable form or
      // digest; a stream whose drawer moved on must not touch another request.
      if (!superseded()) {
        setBusy(null);
        if (!sawDone) void resyncAfterStream(token);
      }
    }
  }

  async function transitionTo(to: State) {
    const token = visitEpochRef.current;
    setBusy(`to:${to}`);
    setPending(null);
    try {
      const updated = await api.transition(id, to);
      if (isCurrentVisit(token, id)) adoptUpdatedRequest(updated);
      onChanged?.();
    } catch (error) {
      if (isCurrentVisit(token, id)) onError(describeError(error));
    } finally {
      if (isCurrentVisit(token, id)) setBusy(null);
    }
  }

  async function dropRequest() {
    const token = visitEpochRef.current;
    setBusy('drop');
    setPending(null);
    try {
      const updated = await api.drop(id);
      if (isCurrentVisit(token, id)) adoptUpdatedRequest(updated);
      onChanged?.();
    } catch (error) {
      if (isCurrentVisit(token, id)) onError(describeError(error));
    } finally {
      if (isCurrentVisit(token, id)) setBusy(null);
    }
  }

  async function indexAndFinalize() {
    const token = visitEpochRef.current;
    setBusy('index');
    setPending(null);
    try {
      const updated = await api.indexAndFinalize(id, digest.trim() === '' ? null : digest, true);
      if (isCurrentVisit(token, id)) {
        adoptUpdatedRequest(updated);
        digestDirty.current = false;
        setDigest(updated.digest ?? '');
      }
      onChanged?.();
    } catch (error) {
      if (isCurrentVisit(token, id)) onError(describeError(error));
    } finally {
      if (isCurrentVisit(token, id)) setBusy(null);
    }
  }

  function confirmThen(key: string, action: () => Promise<void>) {
    if (pending === key) {
      setPending(null);
      void action();
    } else {
      setPending(key);
    }
  }

  const terminal = request && !stale ? isTerminal(request.state) : false;
  const effectiveHarness = form?.harness || selectedCell?.harness || harness;
  const harnessLabel = effectiveHarness
    ? (HARNESS_LABELS[effectiveHarness as HarnessId] ?? effectiveHarness)
    : 'not resolved';
  const harnessSource = form?.harness
    ? 'request override'
    : selectedCell?.harness
      ? `cell ${selectedCell.name}`
      : 'brain default';

  const actions = useMemo(() => {
    if (!request || stale) return null;
    const states: { key: string; label: string; tone?: 'danger' }[] = [];

    if (request.state === 'clarify') {
      if (!request.clarifyStarted) {
        states.push({ key: 'start', label: 'Start clarify' });
      }
      states.push({ key: 'dispatch', label: 'Dispatch' });
    } else if (request.state === 'dispatch') {
      states.push({ key: 'review', label: 'Send to review' });
      states.push({ key: 'clarify', label: 'Back to plan' });
    } else if (request.state === 'review') {
      states.push({ key: 'merge', label: 'Send to merge' });
      states.push({ key: 'finalize', label: 'Finalize' });
      states.push({ key: 'dispatch', label: 'Back to implement' });
    } else if (request.state === 'merge') {
      states.push({ key: 'finalize', label: 'Finalize' });
      states.push({ key: 'review', label: 'Back to review' });
    }
    if (request.state !== 'done' && request.state !== 'dropped') {
      states.push({ key: 'drop', label: 'Drop', tone: 'danger' });
    }
    return states;
  }, [request, stale]);

  // Dispatch from the button's click handler, never while rendering, so the
  // stream guard can read its ref the way event handlers are allowed to.
  function runAction(key: string) {
    switch (key) {
      case 'start':
        return runStream(`/api/requests/${encodeURIComponent(id)}/clarify/start`, 'start');
      case 'dispatch':
        return request?.state === 'clarify'
          ? runStream(`/api/requests/${encodeURIComponent(id)}/dispatch`, 'dispatch')
          : transitionTo('dispatch');
      case 'finalize':
        return runStream(`/api/requests/${encodeURIComponent(id)}/finalize`, 'finalize');
      case 'drop':
        return dropRequest();
      default:
        return transitionTo(key as State);
    }
  }

  return (
    <aside
      data-testid="request-detail"
      className={cn(
        'fixed inset-y-0 right-0 z-40 flex w-full flex-col border-l border-zinc-800 bg-zinc-950 shadow-2xl',
        maximized ? 'max-w-none' : 'md:w-[var(--drawer-w)] md:max-w-none',
      )}
      style={{ '--drawer-w': `${drawerSize.size}px` } as CSSProperties}
    >
      {!maximized ? (
        <PanelResizeHandle
          orientation="vertical"
          label="Resize request"
          testId="request-resize"
          className="left-0 hidden md:block"
          onPointerDown={drawerSize.onPointerDown}
          onDoubleClick={drawerSize.onDoubleClick}
          onKeyDown={drawerSize.onKeyDown}
        />
      ) : null}
      <header className="flex items-center gap-2 border-b border-zinc-800 px-4 py-3">
        {request && !stale ? (
          <>
            <Badge tone={STATE_TONES[request.state]}>{STATE_LABELS[request.state]}</Badge>
            <span
              data-testid="request-title"
              className="min-w-0 flex-1 truncate text-sm font-medium text-zinc-100"
            >
              {request.title}
            </span>
            <span className="hidden text-[11px] text-zinc-500 sm:inline">
              {request.agentStatus}
            </span>
          </>
        ) : (
          <Spinner />
        )}
        <IconButton
          label={maximized ? 'Restore drawer' : 'Maximize drawer'}
          onClick={() => setMaximized((value) => !value)}
        >
          {maximized ? '⤡' : '⤢'}
        </IconButton>
        <IconButton label="Close drawer" onClick={onClose}>
          ×
        </IconButton>
      </header>

      <div className="min-h-0 flex-1 overflow-y-auto px-4 py-4">
        {!request || !form || stale ? (
          <div className="flex h-40 items-center justify-center gap-2 text-sm text-zinc-500">
            <Spinner /> Loading request...
          </div>
        ) : (
          <div className="space-y-5">
            <div className="flex flex-wrap gap-1.5 text-[11px] text-zinc-500">
              <span className="rounded border border-zinc-800 px-1.5 py-0.5 font-mono">
                {request.id.slice(0, 8)}
              </span>
              {request.branch ? (
                <span className="rounded border border-zinc-800 px-1.5 py-0.5 font-mono">
                  {request.branch}
                </span>
              ) : null}
              {request.targetRepo ? (
                <span className="truncate rounded border border-zinc-800 px-1.5 py-0.5 font-mono">
                  {request.targetRepo}
                </span>
              ) : null}
              {effectiveHarness ? (
                <span className="rounded border border-zinc-800 px-1.5 py-0.5 font-mono">
                  harness: {harnessLabel} ({harnessSource})
                </span>
              ) : null}
            </div>

            <div className="space-y-3">
              <Field label="Title">
                <Input value={form.title} onChange={(event) => set('title', event.target.value)} />
              </Field>
              <Field label="Body">
                <Textarea rows={4} value={form.body} onChange={(event) => set('body', event.target.value)} />
              </Field>
              <div className="grid grid-cols-2 gap-3">
                <Field label="Target repo" hint="worktree base">
                  <Input
                    value={form.targetRepo}
                    onChange={(event) => set('targetRepo', event.target.value)}
                    placeholder="optional"
                  />
                </Field>
                <Field label="Cell">
                  <Select
                    value={missingFormCell ? '' : form.cellId}
                    onChange={(event) => set('cellId', event.target.value)}
                  >
                    <option value="">Unassigned</option>
                    {cellsFeed.cells.map((cell) => (
                      <option key={cell.id} value={cell.id}>
                        {cell.name}
                      </option>
                    ))}
                  </Select>
                </Field>
              </div>
              <p className="text-[11px] text-zinc-600">
                {missingFormCell
                  ? "This request's cell was deleted; saving will leave it unassigned."
                  : 'Requests without a cell stay manual; assign one to let its master automate this request.'}
              </p>
              <Field
                label="Harness"
                hint={
                  <span
                    data-testid="harness-effective"
                    data-resolved={effectiveHarness ? 'true' : 'false'}
                  >
                    {`effective: ${harnessLabel} (${harnessSource})`}
                  </span>
                }
              >
                <Select
                  data-testid="harness-select"
                  value={form.harness}
                  onChange={(event) => set('harness', event.target.value)}
                >
                  <option value="">Inherit</option>
                  {HARNESS_IDS.map((id) => (
                    <option key={id} value={id}>
                      {HARNESS_LABELS[id]}
                    </option>
                  ))}
                </Select>
              </Field>
              <Field label="Acceptance criteria">
                <Textarea
                  rows={2}
                  value={form.acceptanceCriteria}
                  onChange={(event) => set('acceptanceCriteria', event.target.value)}
                  placeholder="optional"
                />
              </Field>
              <Field label="Context">
                <Textarea
                  rows={2}
                  value={form.context}
                  onChange={(event) => set('context', event.target.value)}
                  placeholder="optional"
                />
              </Field>
              <Field label="Skills" hint="comma separated">
                <Input
                  value={form.skillsText}
                  onChange={(event) => set('skillsText', event.target.value)}
                  placeholder="e.g. testing, release"
                />
              </Field>
              <div className="grid grid-cols-2 gap-3">
                <Field label="Model">
                  <Select
                    data-testid="model-select"
                    data-model-count={models.length}
                    value={form.model}
                    onChange={(event) => set('model', event.target.value)}
                  >
                    <option value="">Harness default</option>
                    {models.map((model) => (
                      <option key={model.id} value={model.id}>
                        {model.label}
                      </option>
                    ))}
                  </Select>
                </Field>
                <Field label="Effort" hint={supportsEffort ? undefined : 'not used by this harness'}>
                  {supportsEffort ? (
                    <Select value={form.effort} onChange={(event) => set('effort', event.target.value)}>
                      <option value="">Default</option>
                      {efforts.map((effort) => (
                        <option key={effort} value={effort}>
                          {effort}
                        </option>
                      ))}
                    </Select>
                  ) : (
                    <Input value="—" disabled readOnly />
                  )}
                </Field>
              </div>
              <div className="flex flex-wrap items-center gap-4 pt-1">
                <Checkbox
                  label="Groomed"
                  checked={form.groomed}
                  onChange={(event) => set('groomed', event.target.checked)}
                />
                <Checkbox
                  label="Index digest to the KB on finalize"
                  checked={form.kbDigest}
                  onChange={(event) => set('kbDigest', event.target.checked)}
                />
              </div>
              <div className="flex items-center justify-end gap-2">
                {saved ? <span className="text-[11px] text-emerald-400">Saved</span> : null}
                <Button variant="primary" size="sm" disabled={busy !== null} onClick={() => void save()}>
                  {busy === 'save' ? <Spinner /> : 'Save changes'}
                </Button>
              </div>
            </div>

            <Card className="space-y-2 p-3">
              <SectionTitle>Workflow</SectionTitle>
              <div className="flex flex-wrap gap-2">
                {actions?.map((action) => (
                  <Button
                    key={action.key}
                    size="sm"
                    variant={
                      action.tone === 'danger'
                        ? 'danger'
                        : action.key === 'start' || action.key === 'dispatch'
                          ? 'primary'
                          : 'secondary'
                    }
                    disabled={busy !== null}
                    onClick={() =>
                      action.tone === 'danger'
                        ? confirmThen(action.key, () => runAction(action.key))
                        : void runAction(action.key)
                    }
                  >
                    {busy === action.key ? (
                      <Spinner />
                    ) : pending === action.key ? (
                      'Confirm?'
                    ) : (
                      action.label
                    )}
                  </Button>
                ))}
              </div>
              {streamText ? (
                <pre className="max-h-48 overflow-auto whitespace-pre-wrap rounded-lg bg-black/40 p-2 font-mono text-[11px] text-zinc-400">
                  {streamText}
                </pre>
              ) : null}
            </Card>

            {usage && usageRequestId === id ? (
              <Card className="space-y-2 p-3" testId="request-usage-card">
                <div className="flex items-center justify-between gap-3">
                  <SectionTitle>Usage</SectionTitle>
                  <span className="text-xs text-zinc-400">{formatCost(usage.totals)}</span>
                </div>
                <div className="grid grid-cols-3 gap-2 text-center">
                  <div>
                    <p className="text-sm font-semibold text-zinc-100">{usage.totals.turns}</p>
                    <p className="text-[10px] uppercase tracking-wide text-zinc-600">Turns</p>
                  </div>
                  <div>
                    <p className="text-sm font-semibold text-zinc-100">
                      {formatTokens(usage.totals.totalTokens)}
                    </p>
                    <p className="text-[10px] uppercase tracking-wide text-zinc-600">Tokens</p>
                  </div>
                  <div>
                    <p className="text-sm font-semibold text-zinc-100">
                      {usage.totals.unpricedTurns}
                    </p>
                    <p className="text-[10px] uppercase tracking-wide text-zinc-600">Unpriced</p>
                  </div>
                </div>
                <div className="space-y-1 border-t border-zinc-900 pt-2 text-[11px]">
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-zinc-500">Cache R/W</span>
                    <span
                      className="text-zinc-300"
                      title="cache read / cache write"
                    >
                      {formatCachePair(usage.totals)}
                    </span>
                  </div>
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-zinc-500">Hit rate</span>
                    <span
                      className="text-zinc-300"
                      title="cache read ÷ (input + cache read + cache write); — when no cache read reports"
                    >
                      {formatCacheHitRate(usage.totals)}
                    </span>
                  </div>
                </div>
                {usage.byModel.length > 0 ? (
                  <div className="space-y-1 border-t border-zinc-900 pt-2">
                    {usage.byModel.slice(0, 3).map((model) => (
                      <div
                        key={model.key || model.label}
                        className="flex items-center justify-between gap-2 text-[11px]"
                      >
                        <span className="truncate text-zinc-500" title={model.label}>
                          {model.label}
                        </span>
                        <span className="shrink-0 text-zinc-600">{formatCost(model)}</span>
                      </div>
                    ))}
                  </div>
                ) : null}
              </Card>
            ) : null}

      {!terminal ? (
        <div className="space-y-2">
          <SectionTitle>Thread</SectionTitle>
          <Card className="overflow-hidden">
            <RequestHarnessTerminal
              requestId={id}
              harnessLabel={harnessLabel}
              modelLabel={form?.model ?? ''}
              effortLabel={form?.effort ?? ''}
              branch={request.branch}
              onBranch={applyTerminalBranch}
              onError={onError}
              transcript={transcript}
              liveText={liveText}
              fallback={
                <ClarifyChat
                  requestId={id}
                  started={request.state !== 'clarify' || request.clarifyStarted}
                  commands={commands}
                  onError={onError}
                  layoutControls
                  onRequest={(updated) => {
                    if (!isCurrentVisit(visitEpoch, id) || updated.id !== id) return;
                    adoptUpdatedRequest(updated);
                  }}
                  onDone={() => {
                    if (!isCurrentVisit(visitEpoch, id)) return;
                    setUsageRefreshToken((value) => value + 1);
                  }}
                  placeholder="Message this thread…"
                />
              }
            />
          </Card>
        </div>
      ) : (
        <div className="space-y-2">
          <SectionTitle>Transcript</SectionTitle>
          <TranscriptList transcript={transcript} liveText={liveText} />
        </div>
      )}

            <Card testId="finalize-digest" className="space-y-2 p-3">
              <SectionTitle>Finalize digest</SectionTitle>
              <p className="text-[11px] text-zinc-500">
                Review the digest the agent proposed. Indexing stores it in the knowledge base and
                closes the request.
              </p>
              <Textarea
                rows={5}
                value={digest}
                onChange={(event) => {
                  digestDirty.current = true;
                  setDigest(event.target.value);
                  setSaved(false);
                }}
                placeholder="The finalize turn proposes a digest here."
              />
              <div className="flex items-center justify-between gap-2">
                <span className="text-[11px] text-zinc-600">
                  {request.state === 'finalize'
                    ? 'Ready to close.'
                    : 'Available once the request reaches Finalize.'}
                </span>
                <Button
                  variant="primary"
                  size="sm"
                  disabled={request.state !== 'finalize' || busy !== null}
                  onClick={() => confirmThen('index', indexAndFinalize)}
                >
                  {busy === 'index' ? <Spinner /> : pending === 'index' ? 'Confirm index?' : 'Index and finalize'}
                </Button>
              </div>
            </Card>
          </div>
        )}
      </div>
    </aside>
  );
}
