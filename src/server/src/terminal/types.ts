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

export interface TerminalStatus {
  available: boolean;
  cwd: string;
  sessions: number;
  /** True when a reachable daemon owns the sessions. */
  persistent: boolean;
}

export interface TerminalOpenOptions {
  cols?: number;
  rows?: number;
  /** Starting directory; the store falls back to its configured cwd. */
  cwd?: string;
}

export interface TerminalAttachment {
  write(data: string): void;
  resize(cols: number, rows: number): void;
  detach(): void;
}

export interface TerminalBackend {
  status(): Promise<TerminalStatus>;
  list(): Promise<TerminalSessionInfo[]>;
  create(options: TerminalOpenOptions): Promise<TerminalSessionInfo>;
  attach(
    id: string,
    listener: (event: TerminalStreamEvent) => void,
    options?: TerminalOpenOptions,
  ): Promise<TerminalAttachment | null>;
  close(id: string): Promise<boolean>;
  /** Release the brain's resources. Daemon-backed sessions must stay alive. */
  dispose(): Promise<void>;
}
