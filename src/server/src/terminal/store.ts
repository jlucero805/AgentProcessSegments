import { existsSync, statSync } from 'node:fs';
import os from 'node:os';
import { randomUUID } from 'node:crypto';
import { spawn, type IPty } from 'node-pty';
import { Scrollback } from './scrollback.js';
import type {
  TerminalEnsureResult,
  TerminalEvent,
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

export const MAX_SESSIONS = 4;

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

/**
 * PTY ownership and the bounded session list, independent of how a client reaches
 * it. The in-process terminal and the detached daemon both use this store so their
 * lifecycle rules cannot drift.
 */
export class SessionStore {
  private readonly sessions = new Map<string, Session>();

  constructor(
    private readonly enabled: boolean,
    private readonly cwd: string,
  ) {}

  status(): Omit<TerminalStatus, 'persistent'> {
    let alive = 0;
    for (const session of this.sessions.values()) {
      if (session.info.alive) alive += 1;
    }
    return {
      available: this.enabled,
      ...(this.enabled ? {} : { unavailableReason: 'disabled' as const }),
      cwd: directoryOrHome(this.cwd),
      sessions: this.sessions.size,
      alive,
      exited: this.sessions.size - alive,
    };
  }

  list(): TerminalSessionInfo[] {
    return [...this.sessions.values()]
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
    const existing = this.newestSession();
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
    const pty = spawn(shell, ['-l'], {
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

    const id = randomUUID();
    const now = Date.now();
    const session: Session = {
      info: {
        id,
        pid: pty.pid,
        shell,
        cwd,
        createdAt: now,
        lastActivityAt: now,
        alive: true,
        exitCode: null,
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
    if (this.sessions.size < MAX_SESSIONS) return;
    const exited = [...this.sessions.values()]
      .filter((session) => !session.info.alive)
      .sort((a, b) => a.info.createdAt - b.info.createdAt);
    for (const session of exited) {
      this.close(session.info.id);
      if (this.sessions.size < MAX_SESSIONS) return;
    }
    throw new TerminalError(
      `all ${MAX_SESSIONS} terminal sessions are running; close a terminal tab before opening another`,
    );
  }

  /** Newest live session, else the newest session overall; matches the panel's pick. */
  private newestSession(): Session | undefined {
    let newestLive: Session | undefined;
    let newest: Session | undefined;
    for (const session of this.sessions.values()) {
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
