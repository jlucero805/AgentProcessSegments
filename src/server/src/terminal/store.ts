import { existsSync, statSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { spawn, type IPty } from 'node-pty';
import { Scrollback } from './scrollback.js';
import type {
  TerminalEnsureResult,
  TerminalEvent,
  TerminalHarnessMeta,
  TerminalHarnessSpec,
  TerminalKind,
  TerminalOpenOptions,
  TerminalSessionInfo,
  TerminalStatus,
} from './types.js';

export class TerminalError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'TerminalError';
  }
}

export interface SessionStoreOptions {
  /** Override PTY creation for deterministic tests; production uses node-pty. */
  spawn?: (file: string, args: string[], options: Parameters<typeof spawn>[2]) => IPty;
}

/** Desktop shells and request harness terminals have independent pools. */
export const MAX_SESSIONS = 4;
export const MAX_HARNESS_SESSIONS = 4;

/**
 * Preemption is deliberately bounded. A harness that ignores Ctrl-C gets
 * SIGTERM, then SIGKILL, before the caller is allowed to start another driver
 * against the same harness conversation.
 */
const HARNESS_INTERRUPT_GRACE_MS = 2_000;
const HARNESS_TERM_GRACE_MS = 1_000;
const HARNESS_KILL_GRACE_MS = 500;
const HARNESS_POLL_MS = 25;

type TerminalListener = (event: TerminalEvent) => void;

interface Session {
  info: Omit<TerminalSessionInfo, 'attached'>;
  pty: IPty;
  scrollback: Scrollback;
  listeners: Set<TerminalListener>;
  /**
   * The attachment allowed to resize the PTY. Null keeps the legacy last-write
   * behavior for one tab and for clients that never send a focus frame.
   */
  resizeOwner: TerminalListener | null;
}

export interface SessionAttachment {
  session: TerminalSessionInfo;
  /** Bounded scrollback, oldest first. */
  buffer: string;
  write: (data: string) => void;
  /** Claim resize ownership; apply the supplied size when both values are present. */
  focus: (cols?: number, rows?: number) => void;
  /** Resize only while this attachment owns resizing, or while nobody owns it. */
  resize: (cols: number, rows: number) => void;
  detach: () => void;
}

function directoryOrHome(cwd: string): string {
  try {
    if (existsSync(cwd) && statSync(cwd).isDirectory()) return cwd;
  } catch {
    // Fall through to home.
  }
  return os.homedir();
}

function shellPath(): string {
  const candidates = [process.env.SHELL, '/bin/bash', '/bin/zsh', '/bin/sh'];
  for (const candidate of candidates) {
    if (candidate && existsSync(candidate)) return candidate;
  }
  return '/bin/sh';
}

function clamp(value: number | undefined, min: number, max: number, fallback: number): number {
  if (value === undefined || !Number.isFinite(value)) return fallback;
  return Math.min(max, Math.max(min, Math.round(value)));
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * PTY ownership and the bounded session list, independent of how a client reaches
 * it. The in-process terminal and the detached daemon both use this store so their
 * lifecycle rules cannot drift.
 *
 * Desktop shells and request harness terminals share one store but not one pool:
 * opening four request chats must not make the Terminal page unable to open a
 * shell, and closing a request terminal must never evict a desktop shell.
 */
export class SessionStore {
  private readonly sessions = new Map<string, Session>();
  private readonly spawnPty: NonNullable<SessionStoreOptions['spawn']>;
  /** Serializes lifecycle operations for one harness key without blocking others. */
  private readonly harnessKeyQueues = new Map<string, Promise<void>>();

  constructor(
    private readonly enabled: boolean,
    private readonly cwd: string,
    options: SessionStoreOptions = {},
  ) {
    this.spawnPty = options.spawn ?? spawn;
  }

  status(): Omit<TerminalStatus, 'persistent'> {
    let alive = 0;
    let total = 0;
    for (const session of this.sessions.values()) {
      if (this.kind(session) !== 'shell') continue;
      total += 1;
      if (session.info.alive) alive += 1;
    }
    return {
      available: this.enabled,
      ...(this.enabled ? {} : { unavailableReason: 'disabled' as const }),
      cwd: directoryOrHome(this.cwd),
      sessions: total,
      alive,
      exited: total - alive,
    };
  }

  /** Desktop shells only. Harness sessions have their own list. */
  list(): TerminalSessionInfo[] {
    return [...this.sessions.values()]
      .filter((session) => this.kind(session) === 'shell')
      .map((session) => this.info(session))
      .sort((a, b) => a.createdAt - b.createdAt);
  }

  /** Harness sessions, optionally narrowed to one request pool key. */
  listHarness(key?: string): TerminalSessionInfo[] {
    return [...this.sessions.values()]
      .filter((session) => this.kind(session) === 'harness')
      .filter((session) => key === undefined || session.info.key === key)
      .map((session) => this.info(session))
      .sort((a, b) => a.createdAt - b.createdAt);
  }

  /**
   * The panel's auto-open path. Return the session it should attach to, creating one
   * only when none exist. The daemon (or in-process) event loop runs this
   * synchronously, so two tabs opening together cannot each spawn a shell.
   */
  ensure(options: TerminalOpenOptions = {}): TerminalEnsureResult {
    if (!this.enabled) throw new TerminalError('terminal is disabled');
    const existing = this.newestShell();
    if (existing) {
      return { session: this.info(existing), created: false, sessions: this.list() };
    }
    const session = this.create(options);
    return { session, created: true, sessions: this.list() };
  }

  create(options: TerminalOpenOptions = {}): TerminalSessionInfo {
    if (!this.enabled) throw new TerminalError('terminal is disabled');
    this.makeRoom();

    const shell = shellPath();
    const cwd = directoryOrHome(options.cwd ?? this.cwd);
    const pty = this.spawnPty(shell, ['-l'], {
      name: 'xterm-256color',
      cols: clamp(options.cols, 20, 500, 100),
      rows: clamp(options.rows, 5, 200, 30),
      cwd,
      env: {
        ...process.env,
        TERM: 'xterm-256color',
        COLORTERM: 'truecolor',
      },
    });

    return this.track(pty, {
      kind: 'shell',
      shell,
      cwd,
    });
  }

  /**
   * Reuse the live harness session for a key, or create exactly one. A changed
   * config fingerprint or an exited process replaces the old session before the
   * caller attaches. Ensure and stop calls for one key are serialized, so two
   * clients cannot interleave a replacement. A live replacement waits for the
   * old process to exit before the new PTY starts; explicitly closing that old
   * session while it waits cancels the replacement instead of spawning an orphan.
   */
  async ensureHarness(spec: TerminalHarnessSpec): Promise<TerminalEnsureResult> {
    if (!this.enabled) throw new TerminalError('terminal is disabled');
    return this.withHarnessKeyLock(spec.key, async () => {
      const existing = [...this.sessions.values()].find(
        (session) => this.kind(session) === 'harness' && session.info.key === spec.key,
      );
      if (existing) {
        const sameConfig =
          existing.info.alive && existing.info.harness?.fingerprint === spec.meta.fingerprint;
        if (sameConfig) {
          // Reopening a pane does not invent input. Only a real keystroke/paste
          // protects the lease; otherwise the master may take over.
          return {
            session: this.info(existing),
            created: false,
            sessions: this.listHarness(spec.key),
          };
        }
        if (existing.info.alive) {
          const exited = await this.terminateHarness(existing);
          this.assertHarnessTracked(existing, spec.key);
          if (!exited) {
            throw new TerminalError(
              `harness terminal ${spec.key} (pid ${existing.info.pid}) did not exit after the bounded ` +
                'Ctrl-C/SIGTERM/SIGKILL grace',
            );
          }
        }
        this.assertHarnessTracked(existing, spec.key);
        this.close(existing.info.id);
      }

      this.makeRoomHarness();
      const session = this.createHarness(spec);
      return { session, created: true, sessions: this.listHarness(spec.key) };
    });
  }

  private assertHarnessTracked(session: Session, key: string): void {
    if (this.sessions.get(session.info.id) !== session) {
      throw new TerminalError(
        `harness terminal ${key} replacement was canceled because the old session was closed`,
      );
    }
  }

  private async withHarnessKeyLock<T>(key: string, fn: () => Promise<T>): Promise<T> {
    const previous = this.harnessKeyQueues.get(key) ?? Promise.resolve();
    let release = (): void => {};
    const current = new Promise<void>((resolve) => {
      release = resolve;
    });
    const tail = previous.then(() => current);
    this.harnessKeyQueues.set(key, tail);
    await previous;
    try {
      return await fn();
    } finally {
      release();
      if (this.harnessKeyQueues.get(key) === tail) this.harnessKeyQueues.delete(key);
    }
  }

  private createHarness(spec: TerminalHarnessSpec): TerminalSessionInfo {
    const cwd = directoryOrHome(spec.cwd);
    const env: NodeJS.ProcessEnv = { ...process.env };
    for (const key of spec.unsetEnv ?? []) delete env[key];
    Object.assign(env, spec.env, {
      TERM: 'xterm-256color',
      COLORTERM: 'truecolor',
      PWD: cwd,
    });
    const pty = this.spawnPty(spec.command, spec.args, {
      name: 'xterm-256color',
      cols: clamp(spec.cols, 20, 500, 100),
      rows: clamp(spec.rows, 5, 200, 30),
      cwd,
      env,
    });

    return this.track(pty, {
      kind: 'harness',
      shell: path.basename(spec.command),
      cwd,
      key: spec.key,
      harness: spec.meta,
    });
  }

  private track(
    pty: IPty,
    fields: {
      kind: TerminalKind;
      shell: string;
      cwd: string;
      key?: string;
      harness?: TerminalHarnessMeta;
    },
  ): TerminalSessionInfo {
    const id = randomUUID();
    const now = Date.now();
    const session: Session = {
      info: {
        id,
        pid: pty.pid,
        shell: fields.shell,
        cwd: fields.cwd,
        kind: fields.kind,
        createdAt: now,
        lastActivityAt: now,
        lastInputAt: 0,
        alive: true,
        exitCode: null,
        ...(fields.key ? { key: fields.key } : {}),
        ...(fields.harness ? { harness: fields.harness } : {}),
      },
      pty,
      scrollback: new Scrollback(),
      listeners: new Set(),
      resizeOwner: null,
    };
    this.sessions.set(id, session);

    pty.onData((data) => {
      session.info.lastActivityAt = Date.now();
      session.scrollback.append(data);
      this.emit(session, { t: 'data', data });
    });
    pty.onExit(({ exitCode }) => {
      session.info.alive = false;
      session.info.exitCode = exitCode;
      this.emit(session, { t: 'exit', code: exitCode });
    });

    return this.info(session);
  }

  /**
   * Stop the harness session for a key and wait until its process is gone. Sends
   * Ctrl-C first so an interactive CLI can unwind, then SIGTERM and SIGKILL. The
   * stop is queued with ensure for that key, so an in-flight replacement finishes
   * first and is then stopped as well. A process still alive after the final
   * grace is left in place and throws a TerminalError, so the caller cannot start
   * another driver for the same conversation and can retry the stop.
   */
  async stopHarness(key: string): Promise<boolean> {
    return this.withHarnessKeyLock(key, async () => {
      const session = [...this.sessions.values()].find(
        (entry) => this.kind(entry) === 'harness' && entry.info.key === key,
      );
      if (!session) return false;

      const exited = await this.terminateHarness(session);
      if (!exited) {
        throw new TerminalError(
          `harness terminal ${key} (pid ${session.info.pid}) did not exit after the bounded ` +
            'Ctrl-C/SIGTERM/SIGKILL grace',
        );
      }
      this.close(session.info.id);
      return true;
    });
  }

  /** Bounded preemption: Ctrl-C, SIGTERM, SIGKILL; true once exit is observed. */
  private async terminateHarness(session: Session): Promise<boolean> {
    if (session.info.alive) {
      try {
        session.pty.write('\x03');
      } catch {
        // The child may have exited between the lookup and the write.
      }
      await this.waitForExit(session, HARNESS_INTERRUPT_GRACE_MS);
    }
    if (session.info.alive) {
      try {
        session.pty.kill('SIGTERM');
      } catch {
        // Already gone.
      }
      await this.waitForExit(session, HARNESS_TERM_GRACE_MS);
    }
    if (session.info.alive) {
      try {
        session.pty.kill('SIGKILL');
      } catch {
        // Already gone.
      }
      await this.waitForExit(session, HARNESS_KILL_GRACE_MS);
    }
    return !session.info.alive;
  }

  private async waitForExit(session: Session, timeoutMs: number): Promise<boolean> {
    const deadline = Date.now() + timeoutMs;
    while (session.info.alive && Date.now() < deadline) {
      await sleep(HARNESS_POLL_MS);
    }
    return !session.info.alive;
  }

  attach(
    id: string,
    listener: TerminalListener,
  ): SessionAttachment | null {
    const session = this.sessions.get(id);
    if (!session) return null;
    session.listeners.add(listener);
    session.info.lastActivityAt = Date.now();
    return {
      session: this.info(session),
      buffer: session.scrollback.snapshot(),
      write: (data) => this.write(session.info.id, data),
      focus: (cols, rows) => {
        if (!session.listeners.has(listener)) return;
        session.resizeOwner = listener;
        if (cols !== undefined || rows !== undefined) {
          this.applyResize(session, cols ?? 100, rows ?? 30);
        }
      },
      resize: (cols, rows) => {
        if (session.resizeOwner !== null && session.resizeOwner !== listener) return;
        this.applyResize(session, cols, rows);
      },
      detach: () => {
        if (!session.listeners.delete(listener)) return;
        if (session.resizeOwner === listener) session.resizeOwner = null;
      },
    };
  }

  write(id: string, data: string): void {
    const session = this.sessions.get(id);
    if (!session || !session.info.alive) return;
    session.info.lastActivityAt = Date.now();
    session.info.lastInputAt = Date.now();
    session.pty.write(data);
  }

  private applyResize(session: Session, cols: number, rows: number): void {
    if (!session.info.alive) return;
    try {
      session.pty.resize(clamp(cols, 20, 500, 100), clamp(rows, 5, 200, 30));
    } catch {
      // The child may have exited between an input and a resize.
    }
  }

  close(id: string): boolean {
    const session = this.sessions.get(id);
    if (!session) return false;
    this.sessions.delete(id);
    this.emit(session, { t: 'closed' });
    try {
      session.pty.kill();
    } catch {
      // Already gone.
    }
    return true;
  }

  closeAll(): void {
    for (const id of [...this.sessions.keys()]) this.close(id);
  }

  /** Close only when nobody is attached, so orphan cleanup cannot kill a shared shell. */
  closeIfUnattached(id: string): 'closed' | 'attached' | 'missing' {
    const session = this.sessions.get(id);
    if (!session) return 'missing';
    if (session.listeners.size > 0) return 'attached';
    this.close(id);
    return 'closed';
  }

  private makeRoom(): void {
    const shells = [...this.sessions.values()].filter(
      (session) => this.kind(session) === 'shell',
    );
    if (shells.length < MAX_SESSIONS) return;
    const exited = shells
      .filter((session) => !session.info.alive)
      .sort((a, b) => a.info.createdAt - b.info.createdAt);
    for (const session of exited) {
      this.close(session.info.id);
      if (
        [...this.sessions.values()].filter((entry) => this.kind(entry) === 'shell').length <
        MAX_SESSIONS
      ) {
        return;
      }
    }
    throw new TerminalError(
      `all ${MAX_SESSIONS} terminal sessions are running; close a terminal tab before opening another`,
    );
  }

  private makeRoomHarness(): void {
    const harnesses = [...this.sessions.values()].filter(
      (session) => this.kind(session) === 'harness',
    );
    if (harnesses.length < MAX_HARNESS_SESSIONS) return;
    const exited = harnesses
      .filter((session) => !session.info.alive)
      .sort((a, b) => a.info.createdAt - b.info.createdAt);
    for (const session of exited) {
      this.close(session.info.id);
      if (
        [...this.sessions.values()].filter((entry) => this.kind(entry) === 'harness').length <
        MAX_HARNESS_SESSIONS
      ) {
        return;
      }
    }
    const detached = harnesses
      .filter((session) => session.info.alive && session.listeners.size === 0)
      .sort((a, b) => a.info.createdAt - b.info.createdAt);
    for (const session of detached) {
      this.close(session.info.id);
      return;
    }
    throw new TerminalError(
      `all ${MAX_HARNESS_SESSIONS} request terminals are running; close one before opening another`,
    );
  }

  /** Newest live shell, else the newest shell overall; matches the panel's pick. */
  private newestShell(): Session | undefined {
    let newestLive: Session | undefined;
    let newest: Session | undefined;
    for (const session of this.sessions.values()) {
      if (this.kind(session) !== 'shell') continue;
      if (!newest || session.info.createdAt >= newest.info.createdAt) newest = session;
      if (
        session.info.alive &&
        (!newestLive || session.info.createdAt >= newestLive.info.createdAt)
      ) {
        newestLive = session;
      }
    }
    return newestLive ?? newest;
  }

  private kind(session: Session): TerminalKind {
    return session.info.kind ?? 'shell';
  }

  private info(session: Session): TerminalSessionInfo {
    return { ...session.info, attached: session.listeners.size };
  }

  private emit(session: Session, event: TerminalEvent): void {
    for (const listener of [...session.listeners]) {
      try {
        listener(event);
      } catch {
        // A broken client must not take down the PTY or other clients.
      }
    }
  }
}
