import type { TerminalHarnessSpec, TerminalStatus } from './types.js';

/** Bump only for an incompatible daemon/client wire change. */
export const TERMINAL_PROTOCOL_VERSION = 2;
export const TERMINAL_DAEMON_VERSION = '2';

/** A single scrollback replay frame can approach the scrollback cap; leave JSON headroom. */
const MAX_LINE_BYTES = 8 * 1024 * 1024;

export type TerminalRequest =
  | { id: string; op: 'hello'; protocol: number }
  | { id: string; op: 'status' }
  | { id: string; op: 'list' }
  | { id: string; op: 'create'; cols?: number; rows?: number; cwd?: string }
  | { id: string; op: 'ensure'; cols?: number; rows?: number; cwd?: string }
  | { id: string; op: 'ensureHarness'; spec: TerminalHarnessSpec }
  | { id: string; op: 'listHarness'; key?: string }
  | { id: string; op: 'stopHarness'; key: string }
  | { id: string; op: 'close'; sessionId: string }
  | { id: string; op: 'closeIfUnattached'; sessionId: string }
  | { id: string; op: 'attach'; sessionId: string; cols?: number; rows?: number };

/** Post-attach frames sent by the brain over the daemon socket. */
export type TerminalAttachmentFrame =
  | { type: 'input'; data: string }
  | { type: 'resize'; cols: number; rows: number }
  | { type: 'focus'; cols?: number; rows?: number };

export type TerminalErrorCode = 'terminal' | 'unavailable' | 'protocol' | 'bad_request';

export interface TerminalErrorBody {
  code: TerminalErrorCode;
  message: string;
}

export type TerminalResponse =
  | { id: string; ok: true; result?: unknown; protocol?: number; version?: string }
  | { id: string; ok: false; error: TerminalErrorBody };

export type TerminalDaemonStatus = Omit<TerminalStatus, 'persistent'>;

export function encodeFrame(value: unknown): string {
  return `${JSON.stringify(value)}\n`;
}

/**
 * Incremental NDJSON decoder. TCP/Unix sockets can split or coalesce frames, so
 * callers must feed every chunk here instead of slicing on newlines themselves.
 */
export function createFrameDecoder(
  onMessage: (message: unknown) => void,
  onError: (error: Error) => void,
): (chunk: Buffer | string) => void {
  let pending = '';
  let failed = false;

  return (chunk) => {
    if (failed) return;
    pending += chunk.toString();
    if (pending.length > MAX_LINE_BYTES) {
      failed = true;
      pending = '';
      onError(new Error('terminal daemon frame exceeded the size limit'));
      return;
    }

    let newline = pending.indexOf('\n');
    while (newline >= 0) {
      const line = pending.slice(0, newline);
      pending = pending.slice(newline + 1);
      if (line.trim() !== '') {
        try {
          onMessage(JSON.parse(line));
        } catch {
          failed = true;
          onError(new Error('terminal daemon sent invalid JSON'));
          return;
        }
      }
      newline = pending.indexOf('\n');
    }
  };
}
