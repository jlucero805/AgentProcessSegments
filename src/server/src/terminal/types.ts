export interface TerminalSessionInfo {
  id: string;
  pid: number;
  shell: string;
  cwd: string;
  createdAt: number;
  lastActivityAt: number;
  attached: number;
  alive: boolean;
  exitCode: number | null;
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

/** Aggregate counts for the sidebar badge; `sessions` is live plus exited. */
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
  list(): Promise<TerminalSessionInfo[]>;
  create(options: TerminalOpenOptions): Promise<TerminalSessionInfo>;
  /** Auto-open: reuse the newest session or create one when the list is empty. */
  ensure(options: TerminalOpenOptions): Promise<TerminalEnsureResult>;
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
