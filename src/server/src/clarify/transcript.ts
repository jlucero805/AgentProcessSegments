import {
  TRANSCRIPT_MAX_BYTES,
  TRANSCRIPT_MAX_ENTRIES,
  TRANSCRIPT_MAX_FIELD_CHARS,
  type TranscriptMsg,
} from '../domain/request.js';

export interface TranscriptLimits {
  readonly maxEntries: number;
  readonly maxBytes: number;
  readonly maxFieldChars: number;
}

export const DEFAULT_TRANSCRIPT_LIMITS: TranscriptLimits = {
  maxEntries: TRANSCRIPT_MAX_ENTRIES,
  maxBytes: TRANSCRIPT_MAX_BYTES,
  maxFieldChars: TRANSCRIPT_MAX_FIELD_CHARS,
};

function clipField(value: string, cap: number): string {
  return value.length <= cap
    ? value
    : `${value.slice(0, cap)}\n… (${value.length - cap} chars truncated)`;
}

function clipEntry(entry: TranscriptMsg, cap: number): TranscriptMsg {
  const next: TranscriptMsg = { ...entry, text: clipField(entry.text, cap) };
  if (typeof entry.toolId === 'string') next.toolId = clipField(entry.toolId, cap);
  if (typeof entry.toolName === 'string') next.toolName = clipField(entry.toolName, cap);
  if (typeof entry.toolInput === 'string') next.toolInput = clipField(entry.toolInput, cap);
  if (typeof entry.toolResult === 'string') next.toolResult = clipField(entry.toolResult, cap);
  return next;
}

/** Exact UTF-8 byte length of one entry as it is indented inside `JSON.stringify(list, null, 2)`. */
function entryBlockBytes(entry: TranscriptMsg): number {
  const block = `  ${JSON.stringify(entry, null, 2).replace(/\n/g, '\n  ')}`;
  return Buffer.byteLength(block, 'utf8');
}

function fitsSingleEntry(entry: TranscriptMsg, maxBytes: number): boolean {
  return 4 + entryBlockBytes(entry) <= maxBytes;
}

/** Shrink one over-cap entry's free-form fields until it fits alone, or drop it. */
function fitSingleEntry(entry: TranscriptMsg, fieldCap: number, maxBytes: number): TranscriptMsg | null {
  if (!fitsSingleEntry(clipEntry(entry, 0), maxBytes)) return null;
  let low = 0;
  let high = fieldCap;
  while (low < high) {
    const mid = Math.ceil((low + high) / 2);
    if (fitsSingleEntry(clipEntry(entry, mid), maxBytes)) low = mid;
    else high = mid - 1;
  }
  const fitted = clipEntry(entry, low);
  return fitsSingleEntry(fitted, maxBytes) ? fitted : null;
}

/**
 * Keep the newest transcript suffix under the entry and UTF-8 byte caps.
 *
 * The returned array matches `JSON.stringify(bounded, null, 2)` to
 * `TRANSCRIPT_MAX_BYTES` bytes and contains at most `TRANSCRIPT_MAX_ENTRIES`
 * entries. Free-form fields are clipped first so one huge message cannot defeat
 * the byte cap; oldest whole entries are dropped next. The input is not mutated.
 */
export function boundTranscript(
  messages: readonly TranscriptMsg[],
  limits: TranscriptLimits = DEFAULT_TRANSCRIPT_LIMITS,
): TranscriptMsg[] {
  const maxEntries = Math.max(0, Math.floor(limits.maxEntries));
  const maxBytes = Math.max(0, Math.floor(limits.maxBytes));
  const fieldCap = Math.max(0, Math.floor(limits.maxFieldChars));
  if (messages.length === 0 || maxEntries === 0) return [];

  const start = Math.max(0, messages.length - maxEntries);
  const clipped: TranscriptMsg[] = [];
  for (let index = start; index < messages.length; index += 1) {
    clipped.push(clipEntry(messages[index]!, fieldCap));
  }

  const kept: TranscriptMsg[] = [];
  let bytes = 0;
  for (let index = clipped.length - 1; index >= 0; index -= 1) {
    const entry = clipped[index]!;
    const block = entryBlockBytes(entry);
    const nextBytes = kept.length === 0 ? 4 + block : bytes + 2 + block;
    if (nextBytes > maxBytes) {
      if (kept.length === 0) {
        const fitted = fitSingleEntry(messages[start + index]!, fieldCap, maxBytes);
        if (fitted) kept.unshift(fitted);
      }
      break;
    }
    kept.unshift(entry);
    bytes = nextBytes;
  }
  return kept;
}
