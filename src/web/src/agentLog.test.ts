import { describe, expect, it } from 'vitest';
import {
  EMPTY_AGENT_LOG,
  appendAgentLogEntry,
  formatAgentLogText,
  formatAgentLogTimestamp,
  fullAgentLogTimestamp,
  stripTerminalSequences,
  type AgentLogState,
} from './agentLog';
import {
  AGENT_LOG_MAX_BYTES,
  AGENT_LOG_MAX_LINES,
  AGENT_LOG_MAX_LINE_CHARS,
} from './types';

const TS = Date.UTC(2026, 0, 2, 3, 4, 5);

function event(text: string, stream: 'stdout' | 'stderr' = 'stdout') {
  return { t: 'agent_log' as const, harness: 'claude' as const, stream, text, ts: TS };
}

function appendAll(count: number, make: (index: number) => string): AgentLogState {
  let state = EMPTY_AGENT_LOG;
  for (let index = 0; index < count; index += 1) {
    state = appendAgentLogEntry(state, event(make(index)));
  }
  return state;
}

describe('stripTerminalSequences', () => {
  it('removes CSI, OSC, and control characters but keeps tab and newline', () => {
    expect(stripTerminalSequences('a\u001b[31mred\u001b[0m\tb\nc')).toBe('ared\tb\nc');
    expect(stripTerminalSequences('\u001b]0;title\u0007ok')).toBe('ok');
    expect(stripTerminalSequences('\u001b]8;;https://x\u001b\\link')).toBe('link');
    expect(stripTerminalSequences('bell\u0007 nul\u0000 end')).toBe('bell nul end');
    expect(stripTerminalSequences('c1\u009b2Jrest')).toBe('c1rest');
  });
});

describe('formatAgentLogText', () => {
  it('pretty-prints JSON objects and arrays', () => {
    expect(formatAgentLogText('{"b":2,"a":1}')).toBe('{\n  "b": 2,\n  "a": 1\n}');
    expect(formatAgentLogText('[1,2]')).toBe('[\n  1,\n  2\n]');
  });

  it('leaves plain text, scalars, and invalid JSON alone', () => {
    expect(formatAgentLogText('plain stderr')).toBe('plain stderr');
    expect(formatAgentLogText('42')).toBe('42');
    expect(formatAgentLogText('"quoted"')).toBe('"quoted"');
    expect(formatAgentLogText('{not json')).toBe('{not json');
  });

  it('strips control sequences before formatting', () => {
    expect(formatAgentLogText('\u001b[32m{"ok":true}\u001b[0m')).toContain('"ok": true');
  });
});

describe('agent log timestamps', () => {
  it('formats a stable time-only label and a full ISO title', () => {
    expect(formatAgentLogTimestamp(TS)).toBe('03:04:05');
    expect(fullAgentLogTimestamp(TS)).toBe('2026-01-02T03:04:05.000Z');
    expect(formatAgentLogTimestamp(Number.NaN)).toBe('--:--:--');
  });
});

describe('appendAgentLogEntry', () => {
  it('keeps entries in order and assigns unique keys', () => {
    let state = EMPTY_AGENT_LOG;
    state = appendAgentLogEntry(state, event('first'));
    state = appendAgentLogEntry(state, event('second', 'stderr'));

    expect(state.entries.map((entry) => entry.text)).toEqual(['first', 'second']);
    expect(state.entries.map((entry) => entry.id)).toEqual([1, 2]);
    expect(state.entries[1]?.stream).toBe('stderr');
    expect(state.nextId).toBe(3);
    expect(state.hidden).toBe(0);
  });

  it('bounds the line count and reports hidden lines', () => {
    const state = appendAll(AGENT_LOG_MAX_LINES + 10, (index) => `LINE_${index}`);

    expect(state.entries).toHaveLength(AGENT_LOG_MAX_LINES);
    expect(state.entries[0]?.text).toBe('LINE_10');
    expect(state.hidden).toBe(10);
  });

  it('bounds the byte total when lines are large', () => {
    const body = 'x'.repeat(AGENT_LOG_MAX_LINE_CHARS);
    const state = appendAll(40, (index) => `B${index}:${body}`);

    expect(state.entries.length).toBeGreaterThan(0);
    expect(state.entries.length).toBeLessThan(40);
    expect(state.entries.at(-1)?.text.startsWith('B39:')).toBe(true);
    expect(state.bytes).toBeLessThanOrEqual(AGENT_LOG_MAX_BYTES);
  });

  it('truncates an oversized line and strips control sequences', () => {
    const state = appendAgentLogEntry(
      EMPTY_AGENT_LOG,
      event(`\u001b[31m${'y'.repeat(AGENT_LOG_MAX_LINE_CHARS + 100)}`),
    );
    const text = state.entries[0]?.text ?? '';
    expect(text.startsWith('y')).toBe(true);
    expect(text.endsWith('… [truncated]')).toBe(true);
    expect(text).not.toContain('\u001b');
    expect(text.length).toBe(AGENT_LOG_MAX_LINE_CHARS + '… [truncated]'.length);
  });
});
