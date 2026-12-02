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
