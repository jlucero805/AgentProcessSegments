import type { AgentLogEvent, AgentLogStream, HarnessId } from './types';
import {
  AGENT_LOG_MAX_BYTES,
  AGENT_LOG_MAX_LINES,
  AGENT_LOG_MAX_LINE_CHARS,
} from './types';

export interface AgentLogEntry {
  id: number;
  harness: HarnessId;
  stream: AgentLogStream;
  text: string;
  ts: number;
}

export interface AgentLogState {
  entries: AgentLogEntry[];
  /** Lines evicted from the front of the client scrollback. */
  hidden: number;
  /** Monotonic key so React keys stay unique after eviction. */
  nextId: number;
  /** UTF-8 bytes held, mirroring the server ring. */
  bytes: number;
}

export const EMPTY_AGENT_LOG: AgentLogState = {
  entries: [],
  hidden: 0,
  nextId: 1,
  bytes: 0,
};

// CSI (ESC [ …), OSC (ESC ] … BEL/ST), C1 CSI, and single-character escapes.
// Stripping is defense-in-depth; the view still renders text nodes only.
const OSC_SEQUENCE = /\u001B\][^\u0007]*(?:\u0007|\u001B\\)/g;
const CSI_SEQUENCE = /\u001B\[[0-?]*[ -/]*[@-~]/g;
const C1_CSI_SEQUENCE = /\u009B[0-?]*[ -/]*[@-~]/g;
const SINGLE_ESCAPE = /\u001B[@-Z\\-_]/g;
// Remaining C0/C1 controls, keeping tab and newline.
const CONTROL_CHARS = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F]/g;

/** Remove terminal escape and control sequences so a raw line cannot act on the page. */
export function stripTerminalSequences(text: string): string {
  return text
    .replace(OSC_SEQUENCE, '')
    .replace(CSI_SEQUENCE, '')
    .replace(C1_CSI_SEQUENCE, '')
    .replace(SINGLE_ESCAPE, '')
    .replace(CONTROL_CHARS, '');
}

/** Pretty-print JSON objects/arrays; leave plain text and scalars untouched. */
export function formatAgentLogText(text: string): string {
  const clean = stripTerminalSequences(text);
  const trimmed = clean.trim();
  if (!trimmed.startsWith('{') && !trimmed.startsWith('[')) return clean;
  try {
    const parsed: unknown = JSON.parse(clean);
    if (parsed !== null && typeof parsed === 'object') {
      return JSON.stringify(parsed, null, 2);
    }
  } catch {
    // Not JSON after all; show the raw line.
  }
  return clean;
}

function utf8Bytes(text: string): number {
  let bytes = 0;
  for (const char of text) {
    const code = char.codePointAt(0) ?? 0;
    bytes += code < 0x80 ? 1 : code < 0x800 ? 2 : code < 0x10000 ? 3 : 4;
  }
  return bytes;
}

/** Time-only label; the caller puts the full timestamp in a title attribute. */
export function formatAgentLogTimestamp(ts: number): string {
  if (!Number.isFinite(ts)) return '--:--:--';
  return new Date(ts).toISOString().slice(11, 19);
}

export function fullAgentLogTimestamp(ts: number): string {
  if (!Number.isFinite(ts)) return '';
  return new Date(ts).toISOString();
}

/** Append one live line, applying the same caps as the server ring. */
export function appendAgentLogEntry(
  state: AgentLogState,
  event: AgentLogEvent,
): AgentLogState {
  const clean = stripTerminalSequences(event.text);
  const text =
    clean.length > AGENT_LOG_MAX_LINE_CHARS
      ? `${clean.slice(0, AGENT_LOG_MAX_LINE_CHARS)}… [truncated]`
      : clean;
  const entries = [
    ...state.entries,
    {
      id: state.nextId,
      harness: event.harness,
      stream: event.stream,
      text,
      ts: event.ts,
    },
  ];
  let hidden = state.hidden;
  let bytes = state.bytes + utf8Bytes(text);
  let start = 0;
  while (
    entries.length - start > AGENT_LOG_MAX_LINES ||
    bytes > AGENT_LOG_MAX_BYTES
  ) {
    const dropped = entries[start];
    if (!dropped) break;
    bytes -= utf8Bytes(dropped.text);
    start += 1;
    hidden += 1;
  }
  return {
    entries: start === 0 ? entries : entries.slice(start),
    hidden,
    nextId: state.nextId + 1,
    bytes,
  };
}
