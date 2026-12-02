import { describe, expect, it } from 'vitest';
import type { ChatMessage } from './chat';
import { TERMINAL_SCROLLBACK_LIMIT, terminalLines } from './terminal';

function message(
  id: string,
  role: ChatMessage['role'],
  parts: ChatMessage['parts'],
): ChatMessage {
  return { id, role, parts, createdAt: new Date(0) };
}

describe('terminalLines', () => {
  it('returns no lines for an empty transcript', () => {
    expect(terminalLines([])).toEqual({ lines: [], hidden: 0 });
  });

  it('renders prompts, prose, tools, results, errors, and pauses in order', () => {
    const { lines, hidden } = terminalLines([
      message('u1', 'user', [{ type: 'text', text: 'hello' }]),
      message('a1', 'assistant', [
        { type: 'text', text: 'working' },
        { type: 'tool', id: 't1', name: 'aps_read', input: '{"path":"a.ts"}', result: 'contents' },
        { type: 'tool', id: 't2', name: 'aps_fail', input: '', result: 'boom', error: true },
        { type: 'text', text: '⚠ failed' },
        { type: 'text', text: '⏸ paused' },
      ]),
    ]);

    expect(hidden).toBe(0);
    expect(lines.map((line) => ({ kind: line.kind, text: line.text }))).toEqual([
      { kind: 'prompt', text: '$ hello' },
      { kind: 'output', text: 'working' },
      { kind: 'tool', text: '▸ aps_read {"path":"a.ts"}' },
      { kind: 'tool-result', text: '  ↳ contents' },
      { kind: 'tool', text: '▸ aps_fail' },
      { kind: 'error', text: '✗ boom' },
      { kind: 'error', text: '⚠ failed' },
      { kind: 'paused', text: '⏸ paused' },
    ]);
  });

  it('caps the scrollback from the end and reports the hidden count', () => {
    const messages = [
      message('u1', 'user', [{ type: 'text', text: 'one' }]),
      message('u2', 'user', [{ type: 'text', text: 'two' }]),
      message('u3', 'user', [{ type: 'text', text: 'three' }]),
    ];

    const { lines, hidden } = terminalLines(messages, 2);
    expect(hidden).toBe(1);
    expect(lines.map((line) => line.text)).toEqual(['$ two', '$ three']);
    expect(terminalLines(messages).hidden).toBe(0);
    expect(TERMINAL_SCROLLBACK_LIMIT).toBeGreaterThanOrEqual(2);
  });

  it('keeps at least one line for a zero or invalid limit', () => {
    const messages = [message('u1', 'user', [{ type: 'text', text: 'one' }])];
    expect(terminalLines(messages, 0).lines).toHaveLength(1);
    expect(terminalLines(messages, Number.NaN).hidden).toBe(0);
  });
});
