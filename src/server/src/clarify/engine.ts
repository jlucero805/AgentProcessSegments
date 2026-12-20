import { randomUUID } from 'node:crypto';
import { chmodSync, existsSync, readFileSync, renameSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import path from 'node:path';
import type { Config } from '../config.js';
import { requestDir } from '../config.js';
import type { SpendPause } from '../domain/budget.js';
import { isHarnessId, resolveHarness as resolveHarnessOrder, type HarnessId } from '../domain/harness.js';
import {
  clipNotificationText,
  type TurnFailureNotification,
  type TurnFailureSource,
} from '../domain/notifications.js';
import type {
  AgentLogEvent,
  AgentLogStream,
  ClarifyEvent,
  Effort,
  Request,
  TranscriptMsg,
} from '../domain/request.js';
import {
  AGENT_LOG_MAX_BYTES,
  AGENT_LOG_MAX_LINES,
  AGENT_LOG_MAX_LINE_CHARS,
  DEFAULT_AUTOCOMPACT_PERCENT,
} from '../domain/request.js';
import { segmentForState, type SegmentId } from '../process/definition.js';
import {
  KB_SESSION_ID,
  isSetupSession,
  masterCellId,
  setupDraftId,
  summaryCellId,
} from '../domain/sessions.js';
import type { ErrorSink } from '../logging/errors.js';
import { retireLegacyBranchForRequest } from '../maintenance/legacy-branches.js';
import type { RequestRepository } from '../requests/repository.js';
import type { TargetRepoResolver } from '../target-repo.js';
import type { UsageRepository } from '../usage/repository.js';
import {
  claudeTranscriptFile,
  defaultClaudeProjectsDir,
  defaultOpencodeDbPath,
  initializeClaudeState,
  initializeOpencodeState,
  readClaudeHumanUsage,
  readHarnessUsageState,
  readOpencodeHumanUsage,
  writeHarnessUsageState,
  type HarnessLogSources,
  type HumanTuiUsageState,
} from '../usage/harness-usage.js';
import { SpendCapError, spendPauseInterruptMessage } from '../usage/spend-cap.js';
import type { UsageScope } from '../usage/types.js';
import { errorMessage } from '../util/errors.js';
import { ensurePrivateDir, writePrivateFile } from '../util/files.js';
import { isRecord } from '../util/json.js';
import { warnOnce } from '../util/warn-once.js';
import type {
  AgentHarness,
  HarnessCommand,
  HarnessRegistry,
  HarnessSession,
  TurnParserLike,
  TurnUsage,
} from './harness.js';
import { buildFirstPrompt, joinPrompt } from './prompts.js';
import type { AgentProcess } from './transport.js';
import { ensureWorktree, removeWorktree, worktreePath } from './worktree.js';

export {
  KB_SESSION_ID,
  MASTER_SESSION_ID,
  SETUP_SESSION_PREFIX,
  isMasterSession,
  isSetupSession,
  isVirtualSessionId,
  masterCellId,
  masterSessionId,
  setupDraftId,
  setupSessionId,
} from '../domain/sessions.js';

/**
 * Human-readable form of the configured ceiling: `1800000 ms (30m)` for whole
 * minutes, `5000 ms (5s)` otherwise, and plain milliseconds under one second.
 */
function formatTurnTimeout(ms: number): string {
  if (ms >= 60_000 && ms % 60_000 === 0) return `${ms} ms (${ms / 60_000}m)`;
  if (ms >= 1_000) return `${ms} ms (${Math.round(ms / 1_000)}s)`;
  return `${ms} ms`;
}

export interface LiveTurn {
  readonly events: ClarifyEvent[];
  /** Bounded raw CLI lines for live Agent log subscribers; never persisted. */
  readonly agentLog: AgentLogEvent[];
  agentLogBytes: number;
  readonly subscribers: Set<(event: ClarifyEvent) => void>;
  readonly promise: Promise<void>;
  done: boolean;
  cancelled: boolean;
  /** Set when a hard spend cap stopped the turn instead of the user or dispose. */
  stoppedBy: SpendPause | null;
  resolve: () => void;
  failure: string | null;
  /** A safe classification for outbound event notifications. */
  failureEvent: { source: TurnFailureSource; reason: string } | null;
  /** True once the failure has been broadcast to this turn's subscribers. */
  failureReported: boolean;
  /** Index in the seeded transcript where this turn's messages start. */
  readonly transcriptStart: number;
  /** Identity and resolved settings captured once for usage recording. */
  readonly turnId: string;
  readonly scope: UsageScope;
  readonly requestId: string | null;
  readonly cellId: string | null;
  readonly harnessId: HarnessId;
  readonly model: string | null;
  readonly effort: Effort | null;
  readonly autocompactPercent: number | null;
  /** Segment that ran this turn; null outside the request pipeline. */
  readonly segment: SegmentId | null;
  /** Wall-clock start used for the segment's active-time ledger. */
  readonly startedAt: number;
}

interface StoredSession {
  sessionId: string;
  /** The adapter that owns the session id; a mismatch must not be resumed. */
  harness?: string;
  /** False while an interactive launcher has generated an id but not used it yet. */
  started?: boolean;
  /** Claude reports cumulative usage for a resumed session; keep the last total. */
  usage?: StoredUsage;
}

interface StoredUsage {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  cacheReadReported: boolean;
  cacheWriteReported: boolean;
  reasoningTokens: number;
  costUsd: number | null;
}

/** Outcome of reading a persisted conversation-state file. */
type StateRead<T> =
  | { status: 'ok'; value: T }
  | { status: 'missing' }
  | { status: 'unreadable'; reason: string };

function isUniqueConstraint(error: unknown): boolean {
  const code = isRecord(error) ? error['code'] : null;
  return (
    code === 'SQLITE_CONSTRAINT_UNIQUE' ||
    (typeof code === 'string' && code.startsWith('SQLITE_CONSTRAINT'))
  );
}

const EMPTY_USAGE: StoredUsage = {
  inputTokens: 0,
  outputTokens: 0,
  cacheReadTokens: 0,
  cacheWriteTokens: 0,
  cacheReadReported: false,
  cacheWriteReported: false,
  reasoningTokens: 0,
  costUsd: null,
};

interface ActiveProcess {
  harnessId: HarnessId;
  proc: AgentProcess;
}

export interface EngineDeps {
  repo: RequestRepository;
  harnesses: HarnessRegistry;
  config: Config;
  usage: UsageRepository;
  pluginDirs?: () => string[];
  /** Cell-level model/effort/harness and compaction defaults; request values win. */
  cellConfig?: (
    cellId: string,
  ) =>
    | {
        model: string | null;
        effort: Effort | null;
        harness: HarnessId | null;
        autocompactPercent?: number;
        /** Per-cell turn ceiling; null or undefined inherits the config default. */
        turnTimeoutMs?: number | null;
      }
    | null;
  /** Error-only sink; ordinary transcript/turn logs are not persisted here. */
  errors?: ErrorSink;
  /** Optional admission check; returning a pause refuses a new turn. */
  spendCap?: (cellId: string | null) => SpendPause | null;
  /** Called after a usage row is written so hard caps can stop sibling turns. */
  onUsageRecorded?: () => void;
  /** Advisory. A callback failure is logged and never changes the turn. */
  onTurnFailure?: (event: TurnFailureNotification) => void;
  /**
   * Acquire exclusive use of a request conversation before a structured turn.
   * Throws when a master turn must defer to active human input; a human lane
   * move passes `preempt` so the TUI is stopped instead.
   */
  beforeTurn?: (id: string, options?: { preempt?: boolean }) => Promise<void>;
  /** Release the request conversation after a turn (including failure/timeout). */
  afterTurn?: (id: string) => void;
  /** Close the interactive harness terminal for a conversation, if one lives. */
  closeTerminal?: (id: string) => Promise<void> | void;
  /** Harness-owned transcript/usage paths; production uses the inherited home. */
  harnessLogs?: HarnessLogSources;
  /** Shared remote target resolver; local-path fallback when omitted. */
  targetRepos?: TargetRepoResolver;
}

/** How a turn should treat an attached request terminal. */
export interface TurnStartOptions {
  /** A human lane move wins over the TUI; the master leaves this false. */
  preemptTerminal?: boolean;
}

export class Engine {
  private readonly turns = new Map<string, LiveTurn>();
  private readonly parsers = new Map<string, TurnParserLike>();
  private readonly procs = new Map<string, ActiveProcess>();
  private readonly watchdogs = new Map<string, NodeJS.Timeout>();
  /** Background runTurn continuations, so a discarded session can be settled first. */
  private readonly runs = new Map<string, Promise<void>>();
  /** Reserved sessions whose directories were deleted with their cell. */
  private readonly discarded = new Set<string>();

  constructor(private readonly deps: EngineDeps) {}

  private get repo(): RequestRepository {
    return this.deps.repo;
  }

  private get config(): Config {
    return this.deps.config;
  }

  private resolveHarness(id: string, request: Request | null): HarnessId {
    const cellId = request
      ? request.cellId
      : (masterCellId(id) ?? summaryCellId(id));
    const cell = cellId ? (this.deps.cellConfig?.(cellId) ?? null) : null;
    return resolveHarnessOrder({
      request: request?.harness ?? null,
      cell: cell?.harness ?? null,
      process: this.deps.harnesses.defaultId,
    }).harness;
  }

  private harnessFor(harnessId: HarnessId): AgentHarness {
    return this.deps.harnesses.get(harnessId);
  }

  /** Refuse a new turn before any request/session/process side effect. */
  private assertSpend(cellId: string | null): void {
    const pause = this.deps.spendCap?.(cellId) ?? null;
    if (pause) throw new SpendCapError(pause);
  }

  private assertNotDiscarded(id: string): void {
    if (this.discarded.has(id)) throw new Error(`session ${id} was discarded`);
  }

  private async enterTurn(id: string, options: TurnStartOptions = {}): Promise<void> {
    await this.deps.beforeTurn?.(id, {
      preempt: options.preemptTerminal === true,
    });
  }

  private leaveTurn(id: string): void {
    try {
      this.deps.afterTurn?.(id);
    } catch (error) {
      this.deps.errors?.error('engine.afterTurn', error, { session: id });
    }
  }

  private closeInteractive(id: string): Promise<void> {
    try {
      return Promise.resolve(this.deps.closeTerminal?.(id)).catch(() => {});
    } catch {
      return Promise.resolve();
    }
  }

  hasLive(id: string): boolean {
    return this.turns.has(id);
  }

  /** Snapshot of in-flight work so hard-cap enforcement can target a scope. */
  liveTurns(): Array<{ id: string; cellId: string | null; scope: UsageScope }> {
    return [...this.turns.entries()]
      .filter(([, turn]) => !turn.done)
      .map(([id, turn]) => ({ id, cellId: turn.cellId, scope: turn.scope }));
  }

  /**
   * Stop a live turn without disposing the session. The partial transcript is
   * finished and saved; the saved session id is reused by the next message.
   */
  cancel(id: string): boolean {
    const turn = this.turns.get(id);
    if (!turn || turn.done) return false;
    this.stopTurn(id, turn, null);
    return true;
  }

  /**
   * Stop a live turn because a hard spend cap is paused for its scope. The
   * session is kept, the partial transcript is saved with a visible reason, and
   * the next send after the pause clears resumes from the saved session.
   */
  cancelForSpendCap(id: string, pause: SpendPause): boolean {
    const turn = this.turns.get(id);
    if (!turn || turn.done) return false;
    this.stopTurn(id, turn, pause);
    return true;
  }

  private stopTurn(id: string, turn: LiveTurn, stoppedBy: SpendPause | null): void {
    turn.cancelled = true;
    if (stoppedBy) turn.stoppedBy = stoppedBy;
    this.clearWatchdog(id);
    const active = this.procs.get(id);
    this.procs.delete(id);
    if (active) {
      active.proc.kill('SIGTERM');
      const force = setTimeout(() => active.proc.kill('SIGKILL'), 2_000);
      force.unref();
    }
    // Finish now even if the harness is still stuck inside `prepare()`. The
    // later `runTurn` continuation sees `turn.done` and only cleans up.
    this.finishTurn(id, turn, this.repo.get(id) ?? null);
  }

  /**
   * Forget a cell-owned reserved session: cancel any live turn, wait for its
   * background continuation to finish touching the workdir, then delete the
   * whole session directory. Safe to call twice.
   */
  async discardSession(id: string): Promise<void> {
    this.discarded.add(id);
    this.cancel(id);
    const run = this.runs.get(id);
    if (run) await run.catch(() => {});
    await this.closeInteractive(id);
    await rm(requestDir(this.config, id), {
      recursive: true,
      force: true,
      maxRetries: 3,
      retryDelay: 50,
    });
  }

  attach(id: string, emit: (event: ClarifyEvent) => void): boolean {
    const turn = this.turns.get(id);
    if (!turn || turn.done) return false;
    for (const event of turn.events) emit(event);
    // Replay the raw lines before subscribing so a late client misses nothing
    // and every line arrives exactly once.
    for (const event of turn.agentLog) emit(event);
    turn.subscribers.add(emit);
    return true;
  }

  transcript(id: string): TranscriptMsg[] {
    return this.loadTranscript(id);
  }

  /**
   * Resolve the exact native-TUI launch for a request: the same worktree,
   * generated MCP config, harness/model/effort, plugins, and saved session id
   * the headless turn path uses. The returned fingerprint changes whenever the
   * launch config changes, so the daemon can recreate a stale terminal.
   */
  async prepareInteractive(id: string): Promise<{
    command: HarnessCommand;
    harnessId: HarnessId;
    sessionId: string;
    fingerprint: string;
  }> {
    const request = this.repo.require(id);
    const meta = this.turnMeta(id, request, null);
    const harnessId = meta.harnessId;
    const dir = this.privateDir(id);
    const scratch = path.join(dir, 'cwd');
    ensurePrivateDir(scratch);

    let cwd = scratch;
    if (request.targetRepo) {
      const worktree = await ensureWorktree({
        targetRepo: request.targetRepo,
        requestId: id,
        dataDir: this.config.dataDir,
        scratchDir: scratch,
        errors: this.deps.errors,
        ...(this.deps.targetRepos ? { targetRepos: this.deps.targetRepos } : {}),
      });
      cwd = worktree.cwd;
      if (worktree.branch !== request.branch) this.repo.setBranch(id, worktree.branch);
    }

    const stored = this.readStoredSession(id);
    const existingId =
      stored &&
      stored.harness === harnessId &&
      typeof stored.sessionId === 'string' &&
      stored.sessionId !== ''
        ? stored.sessionId
        : null;
    const reusable = existingId !== null;
    const sessionId =
      existingId ??
      (harnessId === 'opencode'
        ? `ses_${randomUUID().replace(/-/g, '')}`
        : randomUUID());
    const sessionStarted = reusable ? stored?.started !== false : false;
    if (!reusable) this.writeSessionRecord(id, harnessId, sessionId, false);

    const pluginDirs = this.deps.pluginDirs?.() ?? [];
    const session: HarnessSession = {
      scope: 'request',
      requestId: id,
      dir,
      cwd,
      sessionId,
      model: meta.model,
      effort: meta.effort,
      autocompactPercent: meta.autocompactPercent,
      pluginDirs,
      sessionStarted,
    };
    const command = await this.harnessFor(harnessId).prepareInteractive(session);
    const fingerprint = JSON.stringify({
      harnessId,
      model: meta.model,
      effort: meta.effort,
      autocompactPercent: meta.autocompactPercent,
      cwd,
      sessionId,
      pluginDirs,
    });
    return { command, harnessId, sessionId, fingerprint };
  }

  /** Start a new harness-log cursor after a TUI launch. */
  resetHumanTuiCursor(id: string, harnessId: HarnessId, sessionId: string): void {
    const request = this.repo.get(id);
    if (!request) return;
    try {
      const state =
        harnessId === 'claude'
          ? initializeClaudeState(
              claudeTranscriptFile(
                this.claudeProjectsDir(),
                this.humanTuiCwd(id, request),
                sessionId,
              ),
              sessionId,
            )
          : initializeOpencodeState(this.opencodeDbPath(), sessionId);
      writeHarnessUsageState(this.humanUsageStateFile(id), state);
    } catch (error) {
      this.deps.errors?.error('usage.harness.reset', error, { request: id, harness: harnessId });
    }
  }

  /**
   * Read completed human TUI usage from the harness's own transcript/store and
   * write it as request-scoped `human_tui` rows. This never creates a segment
   * turn, so marker/status automation stays on the structured-turn path.
   * Unreadable logs are a no-op: the previous behaviour is preserved.
   */
  captureHumanTuiUsage(id: string): number {
    const request = this.repo.get(id);
    if (!request) return 0;
    const harnessId = this.resolveHarness(id, request);
    const sessionId = this.readSession(id, harnessId);
    if (!sessionId) return 0;

    const file = this.humanUsageStateFile(id);
    const stored = readHarnessUsageState(file);
    if (stored.status === 'unreadable') {
      this.deps.errors?.error('usage.harness.state', new Error(stored.reason), { request: id });
      return 0;
    }
    if (stored.status === 'missing') {
      // A TUI from before this build has no cursor; start at the current end so
      // old headless turns are never reclassified as human usage.
      this.resetHumanTuiCursor(id, harnessId, sessionId);
      return 0;
    }
    if (stored.value.harness !== harnessId || stored.value.sessionId !== sessionId) {
      this.resetHumanTuiCursor(id, harnessId, sessionId);
      return 0;
    }

    const now = this.deps.harnessLogs?.now?.() ?? Date.now();
    const cwd = this.humanTuiCwd(id, request);
    const result =
      harnessId === 'claude'
        ? readClaudeHumanUsage(
            claudeTranscriptFile(this.claudeProjectsDir(), cwd, sessionId),
            stored.value,
            now,
          )
        : readOpencodeHumanUsage(this.opencodeDbPath(), stored.value, now);
    if (result.unreadable) {
      this.deps.errors?.error('usage.harness.read', new Error('unreadable harness log'), {
        request: id,
        harness: harnessId,
      });
      return 0;
    }

    const segment = segmentForState(request.state, request.clarifyStarted);
    let recorded = 0;
    if (result.events.length > 0) {
      try {
        for (const event of result.events) {
          try {
            this.deps.usage.record({
              turnId: event.turnId,
              sessionId,
              scope: 'request',
              cellId: request.cellId,
              requestId: id,
              model: event.model,
              effort: harnessId === 'claude' ? (request.effort ?? null) : null,
              inputTokens: event.usage.inputTokens,
              outputTokens: event.usage.outputTokens,
              cacheReadTokens: event.usage.cacheReadTokens,
              cacheWriteTokens: event.usage.cacheWriteTokens,
              cacheReadReported: event.usage.cacheReadReported,
              cacheWriteReported: event.usage.cacheWriteReported,
              reasoningTokens: event.usage.reasoningTokens,
              costUsd: event.usage.costUsd,
              segment,
              source: 'human_tui',
              createdAt: event.createdAt,
            });
            recorded += 1;
          } catch (error) {
            // A state-write failure after a successful row is retried by the
            // deterministic turn id; the unique index makes that retry safe.
            if (!isUniqueConstraint(error)) throw error;
          }
        }
      } catch (error) {
        this.deps.errors?.error('usage.harness.record', error, { request: id });
        return 0;
      }
    }

    const next: HumanTuiUsageState = { ...result.state };
    try {
      writeHarnessUsageState(file, next);
    } catch (error) {
      this.deps.errors?.error('usage.harness.state', error, { request: id });
    }
    // Claude's next resume reports a cumulative total. Move the saved baseline
    // to the whole log so only post-capture work remains in that delta.
    if (harnessId === 'claude' && next.claudeLoggedUsage) {
      this.writeStoredUsage(id, next.claudeLoggedUsage);
    }
    if (recorded > 0) this.deps.onUsageRecorded?.();
    return recorded;
  }

  /** Mark a generated session id as written by the harness, enabling `--resume`. */
  markSessionStarted(id: string): void {
    const state = this.sessionState(id);
    if (state.status !== 'ok' || typeof state.value.sessionId !== 'string') return;
    if (state.value.started === true) return;
    const file = this.stateFile(id, 'session.json');
    if (!this.preserveState(id, 'session', file, state)) return;
    writePrivateFile(file, JSON.stringify({ ...state.value, started: true }, null, 2));
  }

  /**
   * Forget the saved harness session id and drop the process that held it,
   * keeping the transcript, usage, and adapter pin. The next turn starts a
   * fresh harness session. Used when a harness refuses to resume a session
   * whose recorded location no longer exists; returns false when there was
   * nothing to clear.
   */
  clearSavedSession(id: string): boolean {
    const state = this.sessionState(id);
    if (state.status !== 'ok') {
      if (state.status === 'unreadable') {
        this.reportState(id, 'session', this.stateFile(id, 'session.json'), state.reason);
      }
      return false;
    }
    if (typeof state.value.sessionId !== 'string') return false;

    // The interactive terminal still holds the old conversation. Close it before
    // the next turn starts a fresh one.
    void this.closeInteractive(id);

    // A finished turn can leave its child alive for a moment. Dropping only the
    // saved id would reuse that child, which still holds the stale session id,
    // so forget the process too. Never touch a live turn.
    if (!this.turns.has(id)) {
      const active = this.procs.get(id);
      if (active) {
        this.procs.delete(id);
        active.proc.kill('SIGTERM');
        const force = setTimeout(() => active.proc.kill('SIGKILL'), 2_000);
        force.unref();
      }
    }

    const file = this.stateFile(id, 'session.json');
    if (!this.preserveState(id, 'session', file, state)) return false;
    const rest = { ...state.value };
    delete rest.sessionId;
    writePrivateFile(file, JSON.stringify(rest, null, 2));
    return true;
  }

  async start(
    id: string,
    extraPrompt = '',
    segment?: SegmentId,
    options: TurnStartOptions = {},
  ): Promise<LiveTurn> {
    const existing = this.turns.get(id);
    if (existing) return existing;

    this.assertSpend(this.repo.require(id).cellId);
    await this.enterTurn(id, options);
    const live = this.turns.get(id);
    if (live) return live;
    try {
      const request = this.repo.setClarifyStarted(id, true);
      const savedSession = this.readSession(id, this.resolveHarness(id, request));
      const extra = extraPrompt.trim();
      // An enabled intake segment contributes its prompt to the first turn. This
      // is how a cell can add repo identity and standing context after the shared
      // prefix and the ticket.
      const message = savedSession
        ? 'Continue grooming this ticket. Ask the next question you need answered.'
        : joinPrompt(buildFirstPrompt({
            kind: 'groom',
            request,
            ...(extra !== '' ? { extra } : {}),
          }));
      return this.beginTurn(id, message, request, segment);
    } catch (error) {
      this.leaveTurn(id);
      throw error;
    }
  }

  async send(
    id: string,
    text: string,
    segment?: SegmentId,
    options: TurnStartOptions = {},
  ): Promise<LiveTurn> {
    const existing = this.turns.get(id);
    if (existing) return existing;
    // Sending the first message is starting clarify, even if `/start` was skipped.
    this.assertSpend(this.repo.require(id).cellId);
    await this.enterTurn(id, options);
    const live = this.turns.get(id);
    if (live) return live;
    try {
      const request = this.repo.setClarifyStarted(id, true);
      return this.beginTurn(id, text, request, segment);
    } catch (error) {
      this.leaveTurn(id);
      throw error;
    }
  }

  async kickoffDispatch(id: string, options: TurnStartOptions = {}): Promise<LiveTurn> {
    const existing = this.turns.get(id);
    if (existing) return existing;
    await this.enterTurn(id, options);
    const live = this.turns.get(id);
    if (live) return live;
    try {
      const current = this.repo.require(id);
      this.assertSpend(current.cellId);
      const request = current.state === 'dispatch' ? current : this.repo.transition(id, 'dispatch');
      return this.beginTurn(
        id,
        joinPrompt(buildFirstPrompt({ kind: 'dispatch', request })),
        request,
        'implement',
      );
    } catch (error) {
      this.leaveTurn(id);
      throw error;
    }
  }

  async kickoffFinalize(id: string, options: TurnStartOptions = {}): Promise<LiveTurn> {
    const existing = this.turns.get(id);
    if (existing) return existing;
    await this.enterTurn(id, options);
    const live = this.turns.get(id);
    if (live) return live;
    try {
      const current = this.repo.require(id);
      this.assertSpend(current.cellId);
      const request = current.state === 'finalize' ? current : this.repo.transition(id, 'finalize');
      return this.beginTurn(
        id,
        joinPrompt(buildFirstPrompt({ kind: 'finalize', request })),
        request,
        'finalize',
      );
    } catch (error) {
      this.leaveTurn(id);
      throw error;
    }
  }

  async startKb(text: string): Promise<LiveTurn> {
    const existing = this.turns.get(KB_SESSION_ID);
    if (existing) return existing;
    this.assertSpend(null);
    const saved = this.readSession(KB_SESSION_ID, this.deps.harnesses.defaultId);
    const message = saved ? text : joinPrompt(buildFirstPrompt({ kind: 'kb', text }));
    return this.beginTurn(KB_SESSION_ID, message, null);
  }

  /** Chat with a cell master. Advisory and read-only; the scheduler notes into it. */
  async startMaster(
    text: string,
    sessionId: string,
    context?: string,
  ): Promise<LiveTurn> {
    this.assertNotDiscarded(sessionId);
    const existing = this.turns.get(sessionId);
    if (existing) return existing;
    this.assertSpend(masterCellId(sessionId));
    const saved = this.readSession(sessionId, this.resolveHarness(sessionId, null));
    const message = saved
      ? text.trim() === ''
        ? 'Report the current board state and what this cell master has been doing.'
        : text
      : joinPrompt(buildFirstPrompt({ kind: 'master', text, context }));
    return this.beginTurn(sessionId, message, null);
  }

  /** Internal scorecard generator. Read-only and separate from the master chat. */
  async startSummary(
    text: string,
    sessionId: string,
    context?: string,
  ): Promise<LiveTurn> {
    this.assertNotDiscarded(sessionId);
    const existing = this.turns.get(sessionId);
    if (existing) return existing;
    this.assertSpend(summaryCellId(sessionId));
    const saved = this.readSession(sessionId, this.resolveHarness(sessionId, null));
    const message = saved
      ? text
      : joinPrompt(buildFirstPrompt({ kind: 'summary', text, context }));
    return this.beginTurn(sessionId, message, null);
  }

  /** Transient cell-setup chat used by the creation wizard. */
  async startSetup(text: string, sessionId: string): Promise<LiveTurn> {
    const existing = this.turns.get(sessionId);
    if (existing) return existing;
    this.assertSpend(null);
    const saved = this.readSession(sessionId, this.deps.harnesses.defaultId);
    const message = saved
      ? text.trim() === ''
        ? 'Suggest sane defaults for the cell I am creating.'
        : text
      : joinPrompt(buildFirstPrompt({ kind: 'setup', text }));
    return this.beginTurn(sessionId, message, null);
  }

  /** Append a master log line to its chat without starting a model turn. */
  note(id: string, text: string): void {
    if (this.discarded.has(id)) return;
    const trimmed = text.trim();
    if (trimmed === '') return;
    const parser = this.parsers.get(id);
    const entry: TranscriptMsg = {
      role: 'agent',
      kind: 'text',
      text: trimmed,
      ts: Date.now(),
    };
    const transcript = parser ? parser.transcript : this.loadTranscript(id);
    if (parser) parser.transcript.push(entry);
    else transcript.push(entry);
    this.saveTranscript(id, transcript);
    const turn = this.turns.get(id);
    if (turn) this.broadcast(turn, { t: 'text', text: trimmed });
  }

  private beginTurn(
    id: string,
    message: string,
    request: Request | null,
    segment?: SegmentId,
  ): LiveTurn {
    let resolve = () => {};
    const settled = new Promise<void>((done) => {
      resolve = done;
    });

    const meta = this.turnMeta(id, request, segment ?? null);
    const parser = this.harnessFor(meta.harnessId).createParser(this.loadTranscript(id));
    const turn: LiveTurn = {
      events: [],
      agentLog: [],
      agentLogBytes: 0,
      subscribers: new Set(),
      promise: settled,
      done: false,
      cancelled: false,
      stoppedBy: null,
      resolve,
      failure: null,
      failureEvent: null,
      failureReported: false,
      transcriptStart: parser.transcript.length,
      turnId: randomUUID(),
      startedAt: Date.now(),
      ...meta,
    };

    this.turns.set(id, turn);
    this.parsers.set(id, parser);
    if (request) this.repo.setAgentStatus(id, 'working');
    this.armWatchdog(id, turn, request);

    const run = this.runTurn(id, turn, message, request);
    this.runs.set(id, run);
    void run
      .finally(() => {
        if (this.runs.get(id) === run) this.runs.delete(id);
      })
      .catch(() => {});
    return turn;
  }

  /**
   * Resolve the effective scope and settings once per turn. The harness and the
   * usage row must record the same model/effort, so both read this result.
   */
  private turnMeta(
    id: string,
    request: Request | null,
    segment: SegmentId | null,
  ): Pick<
    LiveTurn,
    | 'scope'
    | 'requestId'
    | 'cellId'
    | 'harnessId'
    | 'model'
    | 'effort'
    | 'autocompactPercent'
    | 'segment'
  > {
    const scope: UsageScope = request
      ? 'request'
      : id === KB_SESSION_ID
        ? 'kb'
        : isSetupSession(id)
          ? 'setup'
          : 'master';
    const requestId = request ? request.id : null;
    const cellId = request
      ? request.cellId
      : (masterCellId(id) ?? summaryCellId(id));
    const cell = cellId ? (this.deps.cellConfig?.(cellId) ?? null) : null;
    const harnessId = resolveHarnessOrder({
      request: request?.harness ?? null,
      cell: cell?.harness ?? null,
      process: this.deps.harnesses.defaultId,
    }).harness;
    const cellEffective = cell?.harness ?? this.deps.harnesses.defaultId;
    const inheritsCell = cellEffective === harnessId;
    return {
      scope,
      requestId,
      cellId,
      harnessId,
      model:
        request?.model ??
        (inheritsCell ? cell?.model ?? null : null) ??
        this.config.defaultModels[harnessId] ??
        null,
      effort:
        harnessId === 'claude'
          ? (request?.effort ?? (inheritsCell ? cell?.effort ?? null : null))
          : null,
      autocompactPercent:
        scope === 'request'
          ? (cell?.autocompactPercent ?? DEFAULT_AUTOCOMPACT_PERCENT)
          : null,
      segment: request
        ? (segment ?? segmentForState(request.state, request.clarifyStarted))
        : null,
    };
  }

  private async runTurn(
    id: string,
    turn: LiveTurn,
    message: string,
    request: Request | null,
  ): Promise<void> {
    const parser = this.parsers.get(id);
    if (!parser) return;

    try {
      const proc = await this.ensureProc(id, request, turn);
      if (turn.cancelled || turn.done) {
        proc.kill();
        this.procs.delete(id);
        return;
      }
      this.appendUserMessage(id, message);
      parser.transcript.push({ role: 'you', kind: 'text', text: message, ts: Date.now() });
      proc.writeUserMessage(message);
      await turn.promise;
      if (turn.failure && !turn.cancelled && !turn.failureReported) {
        this.broadcast(turn, { t: 'error', message: turn.failure });
        turn.failureReported = true;
      }
    } catch (error) {
      if (!turn.done && !turn.cancelled) {
        this.deps.errors?.error('engine.turn', error, { session: id });
        const message = errorMessage(error);
        turn.failure = message;
        turn.failureEvent = { source: 'engine.turn', reason: 'engine error' };
        this.broadcast(turn, { t: 'error', message });
        turn.failureReported = true;
      }
    } finally {
      this.finishTurn(id, turn, request);
    }
  }

  private finishTurn(id: string, turn: LiveTurn, request: Request | null): void {
    let owned = false;
    try {
      if (turn.done) return;
      owned = true;
      this.clearWatchdog(id);
      const parser = this.parsers.get(id);
      const transcript = parser ? parser.finalize() : this.loadTranscript(id);
      const warning = turn.stoppedBy
        ? `⏸ ${spendPauseInterruptMessage(turn.stoppedBy)}`
        : turn.failure
          ? `⚠ ${turn.failure}`
          : null;
      if (warning) {
        const alreadySaved = transcript
          .slice(turn.transcriptStart)
          .some((message) => message.kind === 'text' && message.text === warning);
        if (!alreadySaved) {
          transcript.push({
            role: 'agent',
            kind: 'text',
            text: warning,
            ts: Date.now(),
          });
        }
      }
      this.saveTranscript(id, transcript);

      if (request) {
        this.repo.setAgentStatus(id, 'idle');
        this.repo.setUnchecked(id, true);
      }

      if (turn.requestId && turn.segment) {
        try {
          this.deps.usage.segments.recordTurn({
            turnId: turn.turnId,
            requestId: turn.requestId,
            cellId: turn.cellId,
            segment: turn.segment,
            model: turn.model,
            startedAt: turn.startedAt,
            endedAt: Date.now(),
          });
        } catch (error) {
          this.deps.errors?.error('usage.segment', error, {
            session: id,
            turnId: turn.turnId,
          });
        }
      }

      const recorded = this.recordUsage(id, turn, parser);
      this.notifyTurnFailure(id, turn, request);

      const fresh = this.repo.get(id) ?? null;
      turn.done = true;
      if (turn.stoppedBy) this.broadcast(turn, { t: 'paused', pause: turn.stoppedBy });
      this.broadcast(turn, { t: 'done', request: fresh, transcript });

      turn.agentLog.length = 0;
      turn.agentLogBytes = 0;
      this.turns.delete(id);
      this.parsers.delete(id);
      if (recorded) {
        try {
          this.deps.onUsageRecorded?.();
        } catch (error) {
          this.deps.errors?.error('budget.enforce', error, { session: id });
        }
      }
    } finally {
      // Every completion path settles the turn promise here, including a
      // `runTurn` throw that never reached a parser or exit resolve.
      turn.resolve();
      if (owned) this.leaveTurn(id);
    }
  }

  /** Advisory outbound notification for a failed request-scoped turn. */
  private notifyTurnFailure(
    id: string,
    turn: LiveTurn,
    request: Request | null,
  ): void {
    if (
      !turn.failure ||
      turn.scope !== 'request' ||
      turn.requestId === null ||
      request === null
    ) {
      return;
    }
    const failure = turn.failureEvent ?? {
      source: 'engine.turn' as const,
      reason: 'engine error',
    };
    try {
      this.deps.onTurnFailure?.({
        turnId: turn.turnId,
        requestId: turn.requestId,
        requestTitle: clipNotificationText(request.title),
        state: request.state,
        cellId: turn.cellId,
        harness: turn.harnessId,
        model: turn.model,
        source: failure.source,
        reason: failure.reason,
        occurredAt: Date.now(),
      });
    } catch (error) {
      this.deps.errors?.error('notifications.event', error, {
        kind: 'turn.failed',
        session: id,
        turnId: turn.turnId,
      });
    }
  }

  /** Best-effort persistence: a failed usage write never changes turn outcome. */
  private recordUsage(id: string, turn: LiveTurn, parser: TurnParserLike | undefined): boolean {
    const usage = parser?.usage ?? null;
    // A cap stop keeps spend the harness already reported: dropping it would
    // erase real work from the ledger. User stop and timeout still write nothing.
    const reportedBeforeStop = turn.stoppedBy !== null && usage !== null;
    if (!usage || !(parser?.finished === true || reportedBeforeStop)) return false;
    if (turn.cancelled && !reportedBeforeStop) return false;
    const previous = turn.harnessId === 'claude' ? this.readStoredUsage(id) : EMPTY_USAGE;
    const delta = this.deltaUsage(usage, previous);
    try {
      this.deps.usage.record({
        turnId: turn.turnId,
        sessionId: id,
        scope: turn.scope,
        cellId: turn.cellId,
        requestId: turn.requestId,
        model: turn.model,
        effort: turn.effort,
        inputTokens: delta.inputTokens,
        outputTokens: delta.outputTokens,
        cacheReadTokens: delta.cacheReadTokens,
        cacheWriteTokens: delta.cacheWriteTokens,
        cacheReadReported: delta.cacheReadReported,
        cacheWriteReported: delta.cacheWriteReported,
        reasoningTokens: delta.reasoningTokens,
        costUsd: delta.costUsd,
        segment: turn.segment,
        createdAt: Date.now(),
      });
      if (turn.harnessId === 'claude') this.writeStoredUsage(id, usage);
      return true;
    } catch (error) {
      this.deps.errors?.error('usage.record', error, {
        session: id,
        turnId: turn.turnId,
      });
      return false;
    }
  }

  private deltaUsage(current: TurnUsage, previous: StoredUsage): TurnUsage {
    return {
      inputTokens: Math.max(0, current.inputTokens - previous.inputTokens),
      outputTokens: Math.max(0, current.outputTokens - previous.outputTokens),
      cacheReadTokens: Math.max(0, current.cacheReadTokens - previous.cacheReadTokens),
      cacheWriteTokens: Math.max(0, current.cacheWriteTokens - previous.cacheWriteTokens),
      // Presence follows the current cumulative sample, not the delta: a
      // reported total that did not grow is still a reported zero.
      cacheReadReported: current.cacheReadReported,
      cacheWriteReported: current.cacheWriteReported,
      reasoningTokens: Math.max(0, current.reasoningTokens - previous.reasoningTokens),
      costUsd:
        current.costUsd === null
          ? null
          : Math.max(0, current.costUsd - (previous.costUsd ?? 0)),
    };
  }

  private broadcast(turn: LiveTurn, event: ClarifyEvent): void {
    turn.events.push(event);
    for (const subscriber of turn.subscribers) subscriber(event);
  }

  /**
   * Record one raw CLI line for the live Agent log. The bounded ring is kept
   * out of `turn.events`, the transcript, and every log sink.
   */
  private appendAgentLog(turn: LiveTurn, stream: AgentLogStream, text: string): void {
    if (turn.done) return;
    const capped =
      text.length > AGENT_LOG_MAX_LINE_CHARS
        ? `${text.slice(0, AGENT_LOG_MAX_LINE_CHARS)}… [truncated]`
        : text;
    const event: AgentLogEvent = {
      t: 'agent_log',
      harness: turn.harnessId,
      stream,
      text: capped,
      ts: Date.now(),
    };
    turn.agentLog.push(event);
    turn.agentLogBytes += Buffer.byteLength(capped, 'utf8');
    while (
      turn.agentLog.length > AGENT_LOG_MAX_LINES ||
      turn.agentLogBytes > AGENT_LOG_MAX_BYTES
    ) {
      const dropped = turn.agentLog.shift();
      if (!dropped) break;
      turn.agentLogBytes -= Buffer.byteLength(dropped.text, 'utf8');
    }
    for (const subscriber of turn.subscribers) subscriber(event);
  }

  private armWatchdog(id: string, turn: LiveTurn, request: Request | null): void {
    const timeoutMs = this.turnTimeoutMs(turn);
    if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) return;
    const timer = setTimeout(() => this.timeoutTurn(id, turn, request, timeoutMs), timeoutMs);
    timer.unref();
    this.watchdogs.set(id, timer);
  }

  /**
   * The effective ceiling for one turn: the cell's override when it has one,
   * otherwise the brain-wide `APS_TURN_TIMEOUT_MS` default. Resolved once when
   * the turn starts so a mid-turn settings change cannot move the deadline.
   */
  private turnTimeoutMs(turn: LiveTurn): number {
    const cell = turn.cellId ? (this.deps.cellConfig?.(turn.cellId) ?? null) : null;
    return cell?.turnTimeoutMs ?? this.config.turnTimeoutMs;
  }

  private clearWatchdog(id: string): void {
    const timer = this.watchdogs.get(id);
    if (!timer) return;
    clearTimeout(timer);
    this.watchdogs.delete(id);
  }

  private timeoutTurn(
    id: string,
    turn: LiveTurn,
    request: Request | null,
    timeoutMs: number,
  ): void {
    if (turn.done || turn.cancelled) return;
    const active = this.procs.get(id);
    const stderr = active?.proc.recentStderr().trim() ?? '';
    const value = formatTurnTimeout(timeoutMs);
    // Name the ceiling and the session so an operator can tell a timeout from a
    // crash without opening the error log.
    const target = turn.requestId ? `request ${turn.requestId}` : `session ${id}`;
    const message = `agent turn timed out after ${value} (${target})${
      stderr ? `\nstderr:\n${stderr}` : ''
    }`;
    turn.failure = message;
    turn.failureEvent = { source: 'engine.timeout', reason: `timeout after ${value}` };
    // Mark it cancelled so `runTurn` does not broadcast the same failure twice.
    turn.cancelled = true;
    this.deps.errors?.error('engine.timeout', new Error(message), {
      session: id,
      timeoutMs,
      ...(turn.requestId ? { request: turn.requestId } : {}),
      ...(turn.cellId ? { cellId: turn.cellId } : {}),
      ...(stderr ? { stderr } : {}),
    });
    this.broadcast(turn, { t: 'error', message });
    if (active) {
      this.procs.delete(id);
      active.proc.kill('SIGTERM');
      const force = setTimeout(() => active.proc.kill('SIGKILL'), 2_000);
      force.unref();
    }
    // A child that is stuck in `prepare()` may never resolve; finish the turn
    // here so the stream always receives `done`.
    this.finishTurn(id, turn, request);
  }

  private consume(id: string, line: string): void {
    const turn = this.turns.get(id);
    const parser = this.parsers.get(id);
    if (!turn || !parser) return;

    for (const event of parser.push(line)) {
      if (event.t !== 'error') {
        this.broadcast(turn, event);
        continue;
      }
      if (turn.failureReported) continue;
      if (!turn.failure) turn.failure = event.message;
      turn.failureEvent ??= { source: 'engine.result', reason: 'harness error result' };
      turn.failureReported = true;
      const message = turn.failure;
      this.deps.errors?.error('engine.result', new Error(message), {
        session: id,
        harness: turn.harnessId,
        ...(turn.requestId ? { request: turn.requestId } : {}),
      });
      this.broadcast(turn, { t: 'error', message });
    }

    if (parser.sessionId && parser.sessionId !== this.readSession(id, turn.harnessId)) {
      this.writeSession(id, turn.harnessId, parser.sessionId);
    }

    if (parser.finished) turn.resolve();
  }

  private onExit(id: string, proc: AgentProcess, code: number | null): void {
    const active = this.procs.get(id);
    if (!active || active.proc !== proc) return;
    const stderr = active.proc.recentStderr().trim() ?? '';
    this.procs.delete(id);
    const turn = this.turns.get(id);
    // A harness whose process ends after its final event has already finished
    // the turn normally; only an exit before completion is a failure.
    if (!turn || turn.done || turn.cancelled || this.parsers.get(id)?.finished) return;
    turn.failure = `agent process exited with code ${code ?? 'unknown'}${
      stderr ? `\nstderr:\n${stderr}` : ''
    }`;
    turn.failureEvent = {
      source: 'engine.exit',
      reason: `process exited with code ${code ?? 'unknown'}`,
    };
    this.deps.errors?.error('engine.exit', new Error(turn.failure), {
      session: id,
      code,
      ...(stderr ? { stderr } : {}),
    });
    turn.resolve();
  }

  private humanUsageStateFile(id: string): string {
    return path.join(this.privateDir(id), 'human-tui-usage.json');
  }

  /** The same cwd the interactive launcher uses, without creating a worktree. */
  private humanTuiCwd(id: string, request: Request): string {
    const scratch = path.join(this.privateDir(id), 'cwd');
    if (request.targetRepo) {
      const checkout = worktreePath(this.config.dataDir, id);
      if (existsSync(checkout)) return checkout;
    }
    return scratch;
  }

  private claudeProjectsDir(): string {
    return this.deps.harnessLogs?.claudeProjectsDir ?? defaultClaudeProjectsDir();
  }

  private opencodeDbPath(): string {
    return this.deps.harnessLogs?.opencodeDbPath ?? defaultOpencodeDbPath();
  }

  /** Session state dir, kept owner-only so transcripts are not world-readable. */
  private privateDir(id: string): string {
    ensurePrivateDir(path.join(this.config.dataDir, 'requests'));
    const dir = requestDir(this.config, id);
    ensurePrivateDir(dir);
    return dir;
  }

  private async ensureProc(
    id: string,
    request: Request | null,
    turn: LiveTurn,
  ): Promise<AgentProcess> {
    const harnessId = turn.harnessId;
    const existing = this.procs.get(id);
    if (existing && existing.harnessId === harnessId) return existing.proc;
    if (existing) {
      this.procs.delete(id);
      existing.proc.kill('SIGTERM');
      const force = setTimeout(() => existing.proc.kill('SIGKILL'), 2_000);
      force.unref();
    }

    const dir = this.privateDir(id);
    const scratch = path.join(dir, 'cwd');
    ensurePrivateDir(scratch);

    let cwd = scratch;
    if (request?.targetRepo) {
      const worktree = await ensureWorktree({
        targetRepo: request.targetRepo,
        requestId: id,
        dataDir: this.config.dataDir,
        scratchDir: scratch,
        errors: this.deps.errors,
        ...(this.deps.targetRepos ? { targetRepos: this.deps.targetRepos } : {}),
      });
      cwd = worktree.cwd;
      if (worktree.branch !== request.branch) this.repo.setBranch(id, worktree.branch);
    }

    const draftId = isSetupSession(id) ? (setupDraftId(id) ?? undefined) : undefined;
    const harness = this.harnessFor(harnessId);

    const command = await harness.prepare({
      scope: turn.scope,
      requestId: turn.requestId ?? '',
      ...(draftId ? { draftId } : {}),
      dir,
      cwd,
      sessionId: this.readSession(id, harnessId),
      model: turn.model,
      effort: turn.effort,
      autocompactPercent: turn.autocompactPercent,
      pluginDirs: request ? (this.deps.pluginDirs?.() ?? []) : [],
      sessionStarted: this.readSessionStarted(id, harnessId),
    });
    const proc = harness.spawn(command);

    this.procs.set(id, { harnessId, proc });
    const isActive = (): boolean => this.procs.get(id)?.proc === proc;
    proc.onLine((line) => {
      if (!isActive()) return;
      const turn = this.turns.get(id);
      if (turn) this.appendAgentLog(turn, 'stdout', line);
      this.consume(id, line);
    });
    proc.onStderr((line) => {
      if (!isActive()) return;
      const turn = this.turns.get(id);
      if (turn) this.appendAgentLog(turn, 'stderr', line);
    });
    proc.onExit((code) => this.onExit(id, proc, code));
    return proc;
  }

  private stateFile(id: string, name: 'session.json' | 'transcript.json'): string {
    return path.join(requestDir(this.config, id), name);
  }

  private readState<T>(
    file: string,
    shapeReason: string,
    accept: (value: unknown) => T | null,
  ): StateRead<T> {
    let raw: string;
    try {
      raw = readFileSync(file, 'utf8');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { status: 'missing' };
      const code = (error as NodeJS.ErrnoException).code;
      return { status: 'unreadable', reason: `unreadable: ${code ?? 'unknown'}` };
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      // Node's parser message quotes the input; never copy it into a log.
      return { status: 'unreadable', reason: 'invalid JSON' };
    }

    const value = accept(parsed);
    return value === null
      ? { status: 'unreadable', reason: shapeReason }
      : { status: 'ok', value };
  }

  private sessionState(id: string): StateRead<Partial<StoredSession>> {
    return this.readState(this.stateFile(id, 'session.json'), 'not a JSON object', (value) =>
      isRecord(value) ? (value as Partial<StoredSession>) : null,
    );
  }

  private transcriptState(id: string): StateRead<TranscriptMsg[]> {
    return this.readState(this.stateFile(id, 'transcript.json'), 'not a JSON array', (value) =>
      Array.isArray(value) ? (value as TranscriptMsg[]) : null,
    );
  }

  /** Report an unreadable state file once per path for the life of the process. */
  private reportState(
    id: string,
    kind: 'session' | 'transcript',
    file: string,
    reason: string,
    preserved?: string,
  ): void {
    const message = preserved
      ? `preserved unreadable ${kind} state at ${preserved}: ${reason}`
      : `ignoring unreadable ${kind} state at ${file}: ${reason}; it is moved aside before the next write`;
    if (!warnOnce(`engine-state:${file}`, message)) return;
    this.deps.errors?.error(`engine.${kind}.unreadable`, new Error(reason), {
      session: id,
      file,
      reason,
      ...(preserved ? { preserved } : {}),
    });
  }

  /**
   * Move an unreadable state file aside before a write. Returns false when the
   * old bytes could not be preserved, so the caller must skip the write.
   */
  private preserveState<T>(
    id: string,
    kind: 'session' | 'transcript',
    file: string,
    state: StateRead<T>,
  ): boolean {
    if (state.status !== 'unreadable') return true;

    const target = `${file}.unreadable-${Date.now()}-${randomUUID().slice(0, 8)}`;
    try {
      renameSync(file, target);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code ?? 'unknown';
      this.deps.errors?.error(
        `engine.${kind}.unreadable`,
        new Error(`quarantine failed: ${code}`),
        { session: id, file, reason: state.reason, preserved: false },
      );
      console.warn(`refusing to overwrite unreadable ${kind} state at ${file}: ${state.reason}`);
      return false;
    }

    try {
      chmodSync(target, 0o600);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code ?? 'unknown';
      this.deps.errors?.error(
        `engine.${kind}.unreadable`,
        new Error(`quarantine chmod failed: ${code}`),
        { session: id, file, reason: state.reason, preserved: target, chmod: false },
      );
    }

    this.reportState(id, kind, file, state.reason, target);
    return true;
  }

  private readStoredSession(id: string): Partial<StoredSession> | null {
    const state = this.sessionState(id);
    if (state.status === 'ok') return state.value;
    if (state.status === 'unreadable') {
      this.reportState(id, 'session', this.stateFile(id, 'session.json'), state.reason);
    }
    return null;
  }

  private readSession(id: string, expectedHarness: HarnessId): string | null {
    const parsed = this.readStoredSession(id);
    const stored = isHarnessId(parsed?.harness)
      ? parsed.harness
      : this.deps.harnesses.defaultId;
    if (stored !== expectedHarness) return null;
    return typeof parsed?.sessionId === 'string' ? parsed.sessionId : null;
  }

  private readSessionStarted(id: string, expectedHarness: HarnessId): boolean {
    const parsed = this.readStoredSession(id);
    if (parsed?.harness !== expectedHarness) return true;
    return parsed.started !== false;
  }

  private writeSession(id: string, harness: HarnessId, sessionId: string): void {
    const current = this.readStoredSession(id);
    this.writeSessionRecord(
      id,
      harness,
      sessionId,
      true,
      current?.harness === harness ? current.usage : undefined,
    );
  }

  private writeSessionRecord(
    id: string,
    harness: HarnessId,
    sessionId: string,
    started: boolean,
    usage?: StoredUsage,
  ): void {
    const dir = this.privateDir(id);
    const file = path.join(dir, 'session.json');
    const state = this.sessionState(id);
    if (!this.preserveState(id, 'session', file, state)) return;
    const current = state.status === 'ok' ? state.value : null;
    writePrivateFile(
      file,
      JSON.stringify(
        {
          ...current,
          harness,
          sessionId,
          started,
          ...(usage !== undefined ? { usage } : {}),
        },
        null,
        2,
      ),
    );
  }

  private readStoredUsage(id: string): StoredUsage {
    const usage = this.readStoredSession(id)?.usage;
    if (!usage || typeof usage !== 'object') return EMPTY_USAGE;
    return {
      inputTokens: Number(usage.inputTokens ?? 0),
      outputTokens: Number(usage.outputTokens ?? 0),
      cacheReadTokens: Number(usage.cacheReadTokens ?? 0),
      cacheWriteTokens: Number(usage.cacheWriteTokens ?? 0),
      cacheReadReported: usage.cacheReadReported === true,
      cacheWriteReported: usage.cacheWriteReported === true,
      reasoningTokens: Number(usage.reasoningTokens ?? 0),
      costUsd: typeof usage.costUsd === 'number' ? usage.costUsd : null,
    };
  }

  private writeStoredUsage(id: string, usage: StoredUsage): void {
    const dir = this.privateDir(id);
    const file = path.join(dir, 'session.json');
    const state = this.sessionState(id);
    if (!this.preserveState(id, 'session', file, state)) return;
    const current = state.status === 'ok' ? state.value : null;
    writePrivateFile(file, JSON.stringify({ ...current, usage }, null, 2));
  }

  private loadTranscript(id: string): TranscriptMsg[] {
    const state = this.transcriptState(id);
    if (state.status === 'ok') return state.value;
    if (state.status === 'unreadable') {
      this.reportState(id, 'transcript', this.stateFile(id, 'transcript.json'), state.reason);
    }
    return [];
  }

  private saveTranscript(id: string, transcript: TranscriptMsg[]): void {
    const dir = this.privateDir(id);
    const file = path.join(dir, 'transcript.json');
    const state = this.transcriptState(id);
    if (!this.preserveState(id, 'transcript', file, state)) return;
    writePrivateFile(file, JSON.stringify(transcript, null, 2));
  }

  private appendUserMessage(id: string, text: string): void {
    const transcript = this.loadTranscript(id);
    transcript.push({ role: 'you', kind: 'text', text, ts: Date.now() });
    this.saveTranscript(id, transcript);
  }

  async dispose(id: string): Promise<void> {
    const active = this.procs.get(id);
    const turn = this.turns.get(id);
    const request = this.repo.get(id);
    this.clearWatchdog(id);
    active?.proc.kill();
    this.procs.delete(id);

    if (turn && !turn.done) {
      // A terminal route can dispose a live turn. Finish it so the stream gets
      // `done` and the maps are cleaned up even if the harness is stuck.
      turn.cancelled = true;
      this.finishTurn(id, turn, request);
    } else {
      this.turns.delete(id);
      this.parsers.delete(id);
    }

    await this.closeInteractive(id);

    await removeWorktree({
      targetRepo: request?.targetRepo ?? null,
      requestId: id,
      dataDir: this.config.dataDir,
      scratchDir: requestDir(this.config, id),
      ...(this.deps.targetRepos ? { targetRepos: this.deps.targetRepos } : {}),
    });

    if (request) {
      try {
        await retireLegacyBranchForRequest({
          repo: this.repo,
          row: {
            id: request.id,
            state: request.state,
            targetRepo: request.targetRepo,
            branch: request.branch,
          },
          errors: this.deps.errors,
          ...(this.deps.targetRepos ? { targetRepos: this.deps.targetRepos } : {}),
        });
      } catch (error) {
        // Cleanup is best-effort: the state transition is already committed.
        this.deps.errors?.error('maintenance.legacy-branches', error, { requestId: id });
      }
    }
  }
}
