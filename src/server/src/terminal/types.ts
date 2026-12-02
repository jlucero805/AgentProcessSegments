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

/** Aggregate counts for the sidebar badge; `sessions` is live plus exited. */
export interface TerminalStatus {
  available: boolean;
  cwd: string;
  sessions: number;
  alive: number;
  exited: number;
}

export type TerminalEvent =
  | { t: 'data'; data: string }
  | { t: 'exit'; code: number | null }
  | { t: 'closed' };
