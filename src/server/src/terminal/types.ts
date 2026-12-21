export type TerminalKind = 'shell' | 'harness';

/** Server-owned identity for a request harness terminal. Never supplied by a browser. */
export interface TerminalHarnessMeta {
  scope: 'request';
  requestId: string;
  harness: string;
  sessionId: string;
  /** Changes when cwd/model/effort/plugin/session config changes, forcing a recreate. */
  fingerprint: string;
}

/**
 * A server-built launch request for a harness TUI. The command, arguments, env,
 * and cwd are derived from the request; the browser only chooses a size.
 */
export interface TerminalHarnessSpec {
  /** Stable pool identity, currently `request:<id>`. */
  key: string;
  cwd: string;
  command: string;
  args: string[];
  env: Record<string, string>;
  /** Inherited environment keys to remove before applying `env`. */
  unsetEnv?: string[];
  cols?: number;
  rows?: number;
  meta: TerminalHarnessMeta;
}

export interface TerminalSessionInfo {
  id: string;
  pid: number;
  /** The launched executable: the login shell or the harness binary. */
  shell: string;
  cwd: string;
  createdAt: number;
  lastActivityAt: number;
  /** Last real human keystroke/paste; presence, focus, resize, and replay do not touch it. */
  lastInputAt?: number;
  attached: number;
  alive: boolean;
  exitCode: number | null;
  /** Absent on older daemons; present on every session this brain creates. */
  kind?: TerminalKind;
  /** Present only on harness sessions. */
  key?: string;
  harness?: TerminalHarnessMeta;
}

/** Result of the auto-open path: the session to attach to and whether we spawned it. */
export interface TerminalEnsureResult {
  session: TerminalSessionInfo;
  created: boolean;
  sessions: TerminalSessionInfo[];
}

export type TerminalEvent =
  | { t: 'data'; data: string }
  | { t: 'exit'; code: number | null }
  | { t: 'closed' };

/** Frames a terminal attachment can deliver to the browser. */
export type TerminalStreamEvent =
  | { t: 'ready'; session: TerminalSessionInfo }
  | { t: 'buffer'; data: string }
  | { t: 'error'; message: string }
  | TerminalEvent;

/** Aggregate counts for the sidebar badge; `sessions` is live plus exited shells. */
export interface TerminalStatus {
  available: boolean;
  cwd: string;
  sessions: number;
  alive: number;
  exited: number;
  /** True when a reachable daemon owns the sessions. */
  persistent: boolean;
  /** Why the terminal is unavailable; absent when available or from an older server. */
  unavailableReason?: 'disabled' | 'daemon-unavailable';
}

export interface TerminalOpenOptions {
  cols?: number;
  rows?: number;
  /** Starting directory; the store falls back to its configured cwd. */
  cwd?: string;
}

export interface TerminalAttachment {
  write(data: string): void;
  /** Claim resize ownership; apply the supplied size when both values are present. */
  focus(cols?: number, rows?: number): void;
  resize(cols: number, rows: number): void;
  detach(): void;
}

export interface TerminalBackend {
  status(): Promise<TerminalStatus>;
  /** Desktop shell sessions only; harness sessions are queried with `listHarness`. */
  list(): Promise<TerminalSessionInfo[]>;
  create(options: TerminalOpenOptions): Promise<TerminalSessionInfo>;
  /** Auto-open: reuse the newest shell or create one when none exist. */
  ensure(options: TerminalOpenOptions): Promise<TerminalEnsureResult>;
  /** Reuse or create the one harness session for a server-derived launch spec. */
  ensureHarness(spec: TerminalHarnessSpec): Promise<TerminalEnsureResult>;
  /** Harness sessions, optionally narrowed to one pool key. */
  listHarness(key?: string): Promise<TerminalSessionInfo[]>;
  /**
   * Stop and remove the harness session for a pool key. Rejects with
   * `TerminalError` when the process is still alive after the bounded stop.
   */
  stopHarness(key: string): Promise<boolean>;
  attach(
    id: string,
    listener: (event: TerminalStreamEvent) => void,
    options?: TerminalOpenOptions,
  ): Promise<TerminalAttachment | null>;
  close(id: string): Promise<boolean>;
  /** Close only when no client is attached, so orphan cleanup cannot kill a shared shell. */
  closeIfUnattached(id: string): Promise<'closed' | 'attached' | 'missing'>;
  /** Release the brain's resources. Daemon-backed sessions must stay alive. */
  dispose(): Promise<void>;
}
