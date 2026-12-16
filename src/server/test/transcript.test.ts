import { describe, expect, it } from 'vitest';
import {
  TRANSCRIPT_MAX_BYTES,
  TRANSCRIPT_MAX_ENTRIES,
  TRANSCRIPT_MAX_FIELD_CHARS,
  type TranscriptMsg,
} from '../src/domain/request.js';
import { boundTranscript, type TranscriptLimits } from '../src/clarify/transcript.js';

function message(index: number, overrides: Partial<TranscriptMsg> = {}): TranscriptMsg {
  return {
    role: index % 2 === 0 ? 'you' : 'agent',
    kind: 'text',
    text: `message-${index}`,
    ts: index,
    ...overrides,
  };
}

function serializedBytes(transcript: TranscriptMsg[]): number {
  return Buffer.byteLength(JSON.stringify(transcript, null, 2), 'utf8');
}

function limits(overrides: Partial<TranscriptLimits>): TranscriptLimits {
  return {
    maxEntries: TRANSCRIPT_MAX_ENTRIES,
    maxBytes: TRANSCRIPT_MAX_BYTES,
    maxFieldChars: TRANSCRIPT_MAX_FIELD_CHARS,
    ...overrides,
  };
}

describe('boundTranscript', () => {
  it('keeps an empty transcript empty', () => {
    expect(boundTranscript([])).toEqual([]);
  });

  it('returns an under-cap transcript unchanged without mutating the input', () => {
    const input = [message(1), message(2, { role: 'agent' })];
    const snapshot = structuredClone(input);

    const bounded = boundTranscript(input);

    expect(bounded).toEqual(snapshot);
    expect(bounded).not.toBe(input);
    expect(input).toEqual(snapshot);
  });

  it('keeps the newest entries up to the entry cap', () => {
    const input = Array.from({ length: TRANSCRIPT_MAX_ENTRIES + 5 }, (_, index) =>
      message(index),
    );

    const bounded = boundTranscript(input);

    expect(bounded).toHaveLength(TRANSCRIPT_MAX_ENTRIES);
    expect(bounded[0]?.text).toBe('message-5');
    expect(bounded.at(-1)?.text).toBe(`message-${TRANSCRIPT_MAX_ENTRIES + 4}`);
  });

  it('keeps the newest suffix under the exact UTF-8 byte cap', () => {
    const cap = 400;
    const input = Array.from({ length: 12 }, (_, index) =>
      message(index, { text: `entry-${index}-${'é'.repeat(40)}` }),
    );

    const bounded = boundTranscript(input, limits({ maxBytes: cap }));

    expect(bounded.length).toBeGreaterThan(0);
    expect(bounded.length).toBeLessThan(input.length);
    expect(serializedBytes(bounded)).toBeLessThanOrEqual(cap);
    expect(bounded.at(-1)?.text).toBe(input.at(-1)?.text);
    const firstKept = input.findIndex((entry) => entry.ts === bounded[0]?.ts);
    expect(firstKept).toBe(input.length - bounded.length);
  });

  it('measures the byte cap in UTF-8 bytes rather than JavaScript characters', () => {
    const input = [message(1, { text: '😀'.repeat(30) }), message(2, { text: 'ok' })];
    const charCount = JSON.stringify(input, null, 2).length;
    const byteCount = serializedBytes(input);
    const cap = Math.floor((charCount + byteCount) / 2);

    expect(charCount).toBeLessThanOrEqual(cap);
    expect(byteCount).toBeGreaterThan(cap);
    const bounded = boundTranscript(input, limits({ maxBytes: cap }));
    expect(serializedBytes(bounded)).toBeLessThanOrEqual(cap);
    expect(bounded.at(-1)?.text).toBe('ok');
  });

  it('clips oversized free-form fields with the count-only truncation suffix', () => {
    const long = 'x'.repeat(TRANSCRIPT_MAX_FIELD_CHARS + 25);
    const input: TranscriptMsg[] = [
      {
        role: 'agent',
        kind: 'tool',
        text: long,
        toolId: long,
        toolName: long,
        toolInput: long,
        toolResult: long,
        ts: 1,
      },
    ];

    const bounded = boundTranscript(input);

    expect(bounded).toHaveLength(1);
    const entry = bounded[0]!;
    for (const field of [entry.text, entry.toolId, entry.toolName, entry.toolInput, entry.toolResult]) {
      expect(field).toContain('… (25 chars truncated)');
      expect(field?.startsWith('x'.repeat(TRANSCRIPT_MAX_FIELD_CHARS))).toBe(true);
    }
    expect(serializedBytes(bounded)).toBeLessThanOrEqual(TRANSCRIPT_MAX_BYTES);
    expect(input[0]?.text).toBe(long);
  });

  it('shrinks a single entry that still exceeds the byte cap and drops one that cannot fit', () => {
    const entry = message(1, { text: 'a'.repeat(2_000) });

    const shrunk = boundTranscript([entry], limits({ maxFieldChars: 1_000, maxBytes: 300 }));
    expect(shrunk).toHaveLength(1);
    expect(serializedBytes(shrunk)).toBeLessThanOrEqual(300);
    expect(shrunk[0]?.text).toContain('chars truncated');

    expect(boundTranscript([entry], limits({ maxFieldChars: 1_000, maxBytes: 10 }))).toEqual([]);
  });

  it('drops entries from the front so one oversized newest entry still fits', () => {
    const input = [
      message(1),
      message(2, { text: 'b'.repeat(5_000) }),
    ];

    const bounded = boundTranscript(input, limits({ maxFieldChars: 500, maxBytes: 250 }));

    expect(bounded).toHaveLength(1);
    expect(bounded[0]?.ts).toBe(2);
    expect(serializedBytes(bounded)).toBeLessThanOrEqual(250);
  });
});
