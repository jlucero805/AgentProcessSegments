import type { Engine } from '../clarify/engine.js';
import type { AgentStatus } from '../domain/request.js';
import type { ErrorSink } from '../logging/errors.js';
import type { RequestRepository } from '../requests/repository.js';
import { TerminalUnavailableError } from './client.js';
import { TerminalError } from './store.js';
import type { TerminalBackend, TerminalEnsureResult, TerminalSessionInfo } from './types.js';

/** A master turn asked for a conversation a human is actively using. */
export class SessionBusyError extends Error {
  constructor(message = 'The request terminal is in use; the master will retry on a later cycle.') {
    super(message);
    this.name = 'SessionBusyError';
  }
}

/** A human-requested handoff could not stop the interactive TUI safely. */
export class HandoffError extends Error {
  readonly code = 'handoff_failed';

  constructor(
    message = 'Could not hand this request to the master; close the terminal and retry.',
    options?: ErrorOptions,
  ) {
    super(message, options);
    this.name = 'HandoffError';
  }
}

export interface HarnessTerminalStatus {
  available: boolean;
  owner: 'human' | 'master' | 'none';
  /** True while the operator explicitly holds the conversation against master turns. */
  humanHeld: boolean;
  session: TerminalSessionInfo | null;
  agentStatus: AgentStatus;
  /** The request branch a first ensure may have stored; null when there is none. */
  branch: string | null;
  unavailableReason?: 'disabled' | 'daemon-unavailable';
}

export interface HarnessTerminalServiceDeps {
  repo: RequestRepository;
  engine: Engine;
  terminal: TerminalBackend;
  errors?: ErrorSink;
  /** How long an attached TUI must be quiet before the master may preempt it. */
  idleMs?: number;
  /** How often live request TUIs are scanned for human usage. */
  humanUsagePollMs?: number;
}

function requestKey(id: string): string {
  return `request:${id}`;
}

/**
 * Owns the request harness terminal lifecycle and the single-driver lease.
 *
 * The browser only asks to ensure/close a request terminal. The command, args,
 * env, and cwd come from `Engine.prepareInteractive`, which shares the headless
 * turn's worktree and generated MCP config. Before a structured turn, the engine
 * calls `beforeTurn`: an attached terminal that has been quiet for `idleMs` is
 * stopped and removed; an actively used one refuses the turn so the master can
 * skip this cycle instead of interrupting a human.
 */
export class HarnessTerminalService {
  private static readonly HUMAN_HOLD_MS = 30 * 60_000;
  private readonly idleMs: number;
  private readonly humanUsagePollMs: number;
  /** Conversations with a turn in flight or about to start. */
  private readonly leased = new Set<string>();
  /** Per-request async lock so ensure and beforeTurn cannot race. */
  private readonly locks = new Map<string, Promise<void>>();
  /** Requests the operator took over; master turns defer until released or expired. */
  private readonly held = new Map<string, number>();
  private usageTimer: NodeJS.Timeout | null = null;

  constructor(private readonly deps: HarnessTerminalServiceDeps) {
    this.idleMs = deps.idleMs ?? 60_000;
    this.humanUsagePollMs = deps.humanUsagePollMs ?? 30_000;
  }

  /** Begin the best-effort scan for usage written by live human TUIs. */
  start(): void {
    if (this.usageTimer) return;
    this.usageTimer = setInterval(() => void this.captureLiveUsage(), this.humanUsagePollMs);
    this.usageTimer.unref();
  }

  stopUsagePolling(): void {
    if (!this.usageTimer) return;
    clearInterval(this.usageTimer);
    this.usageTimer = null;
  }

  async ensure(
    id: string,
    options: { cols?: number; rows?: number } = {},
  ): Promise<TerminalEnsureResult> {
    return this.withLock(id, async () => {
      this.deps.repo.require(id);
      if (this.leased.has(id) || this.deps.engine.hasLive(id)) {
        throw new SessionBusyError('The master is working on this request. Try again when it is idle.');
      }

      const status = await this.deps.terminal.status();
      if (!status.available) {
        throw new TerminalUnavailableError(
          status.unavailableReason === 'disabled'
            ? 'the terminal is disabled'
            : 'the terminal daemon is unavailable',
        );
      }

      // A live pane may have finished a human turn since the last poll. Capture
      // it before prepare/reset so a config change cannot strand its usage.
      const key = requestKey(id);
      try {
        const existing = await this.deps.terminal.listHarness(key);
        if (existing.length > 0) this.deps.engine.captureHumanTuiUsage(id);
      } catch (error) {
        this.deps.errors?.error('terminal.harness.usage', error, { request: id });
      }

      const prepared = await this.deps.engine.prepareInteractive(id);
      const result = await this.deps.terminal.ensureHarness({
        key,
        cwd: prepared.command.cwd,
        command: prepared.command.cmd,
        args: prepared.command.args,
        env: prepared.command.env,
        ...(prepared.command.unsetEnv ? { unsetEnv: prepared.command.unsetEnv } : {}),
        ...(options.cols !== undefined ? { cols: options.cols } : {}),
        ...(options.rows !== undefined ? { rows: options.rows } : {}),
        meta: {
          scope: 'request',
          requestId: id,
          harness: prepared.harnessId,
          sessionId: prepared.sessionId,
          fingerprint: prepared.fingerprint,
        },
      });
      // The harness has now been launched with this id. A later `--resume`
      // (Claude) is valid even if the first TUI exits before its first turn.
      this.deps.engine.markSessionStarted(id);
      if (result.created) {
        // New PTY: skip every message already in the harness log (previous
        // headless turns and the just-launched process's startup output).
        this.deps.engine.resetHumanTuiCursor(id, prepared.harnessId, prepared.sessionId);
      }
      return result;
    });
  }

  async status(id: string): Promise<HarnessTerminalStatus> {
    const request = this.deps.repo.require(id);
    const status = await this.deps.terminal.status();
    let session: TerminalSessionInfo | null = null;
    if (status.available) {
      try {
        const sessions = await this.deps.terminal.listHarness(requestKey(id));
        session = sessions.find((entry) => entry.alive) ?? sessions[0] ?? null;
        if (session?.alive) this.deps.engine.captureHumanTuiUsage(id);
      } catch (error) {
        this.deps.errors?.error('terminal.harness.status', error, { request: id });
      }
    }
    const master = this.leased.has(id) || this.deps.engine.hasLive(id);
    return {
      available: status.available,
      owner: master ? 'master' : session ? 'human' : 'none',
      humanHeld: this.isHeld(id),
      session,
      agentStatus: request.agentStatus,
      branch: request.branch,
      ...(status.unavailableReason ? { unavailableReason: status.unavailableReason } : {}),
    };
  }

  /** Stop the master turn and keep the conversation for the operator. */
  async takeOver(id: string): Promise<void> {
    this.deps.repo.require(id);
    this.deps.engine.cancel(id);
    this.held.set(id, Date.now() + HarnessTerminalService.HUMAN_HOLD_MS);
  }

  /** Release a manual hold so the master may run on a later cycle. */
  handBack(id: string): void {
    this.held.delete(id);
  }

  private isHeld(id: string): boolean {
    const until = this.held.get(id);
    if (until === undefined) return false;
    if (Date.now() >= until) {
      this.held.delete(id);
      return false;
    }
    return true;
  }

  async close(id: string): Promise<boolean> {
    this.held.delete(id);
    return this.withLock(id, async () => {
      const stopped = await this.stop(requestKey(id));
      if (stopped) this.deps.engine.captureHumanTuiUsage(id);
      return stopped;
    });
  }

  /**
   * Called by the engine before a structured turn starts. A master turn may
   * defer when real human input is inside the idle window; a human lane move
   * (`preempt: true`) always wins and stops the TUI.
   */
  async beforeTurn(id: string, options: { preempt?: boolean } = {}): Promise<void> {
    if (this.deps.repo.get(id) === null) return;
    await this.withLock(id, async () => {
      if (options.preempt !== true && this.isHeld(id)) {
        throw new SessionBusyError('You have manual control of this request terminal.');
      }
      if (options.preempt === true) this.held.delete(id);
      this.leased.add(id);
      const key = requestKey(id);
      let sessions: TerminalSessionInfo[];
      try {
        sessions = await this.deps.terminal.listHarness(key);
      } catch (error) {
        if (error instanceof TerminalUnavailableError) return;
        this.leased.delete(id);
        throw error;
      }
      const session = sessions.find((entry) => entry.alive) ?? sessions[0];
      if (!session) return;

      // Only real human input refreshes the lease. Presence, attach, focus,
      // resize, and replay frames leave `lastInputAt` alone; `ensure` seeds it
      // once so a freshly opened pane gets the idle window before a takeover.
      const lastInputAt = session.lastInputAt ?? session.lastActivityAt;
      if (
        options.preempt !== true &&
        session.attached > 0 &&
        Date.now() - lastInputAt < this.idleMs
      ) {
        this.leased.delete(id);
        throw new SessionBusyError();
      }

      try {
        await this.deps.terminal.stopHarness(key);
      } catch (error) {
        if (error instanceof TerminalUnavailableError) return;
        this.leased.delete(id);
        if (error instanceof TerminalError) {
          this.deps.errors?.error('terminal.harness.handoff', error, { request: id });
          throw new HandoffError(undefined, { cause: error });
        }
        throw error;
      }

      const remaining = await this.deps.terminal.listHarness(key).catch(() => []);
      if (remaining.some((entry) => entry.alive)) {
        this.leased.delete(id);
        throw new HandoffError();
      }
      // The PTY is gone; read its final completed messages before the headless
      // turn resumes the same harness session.
      this.deps.engine.captureHumanTuiUsage(id);
    });
  }

  /** Called after every structured turn, including failure and timeout. */
  afterTurn(id: string): void {
    this.leased.delete(id);
  }

  /** Engine dispose/discard path: close immediately, never preempt with a grace period. */
  async closeForRequest(id: string): Promise<void> {
    await this.withLock(id, async () => {
      const key = requestKey(id);
      try {
        const sessions = await this.deps.terminal.listHarness(key);
        if (sessions.length > 0) this.deps.engine.captureHumanTuiUsage(id);
        for (const session of sessions) await this.deps.terminal.close(session.id);
      } catch (error) {
        this.deps.errors?.error('terminal.harness.close', error, { request: id });
      }
      this.leased.delete(id);
      this.held.delete(id);
    });
  }

  private async captureLiveUsage(): Promise<void> {
    let sessions: TerminalSessionInfo[];
    try {
      sessions = await this.deps.terminal.listHarness();
    } catch (error) {
      if (!(error instanceof TerminalUnavailableError)) {
        this.deps.errors?.error('terminal.harness.usage', error);
      }
      return;
    }
    const requests = new Set<string>();
    for (const session of sessions) {
      if (!session.alive) continue;
      const id = session.harness?.requestId;
      if (id) requests.add(id);
    }
    for (const id of requests) {
      try {
        this.deps.engine.captureHumanTuiUsage(id);
      } catch (error) {
        this.deps.errors?.error('terminal.harness.usage', error, { request: id });
      }
    }
  }

  private async stop(key: string): Promise<boolean> {
    try {
      const stopped = await this.deps.terminal.stopHarness(key);
      return stopped;
    } catch (error) {
      if (error instanceof TerminalUnavailableError) return false;
      throw error;
    }
  }

  private async withLock<T>(id: string, fn: () => Promise<T>): Promise<T> {
    const previous = this.locks.get(id) ?? Promise.resolve();
    let release = (): void => {};
    const current = new Promise<void>((resolve) => {
      release = resolve;
    });
    const tail = previous.then(() => current);
    this.locks.set(id, tail);
    await previous;
    try {
      return await fn();
    } finally {
      release();
      if (this.locks.get(id) === tail) this.locks.delete(id);
    }
  }
}
