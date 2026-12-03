import { describe, expect, it } from 'vitest';
import { sameTerminalSessions, TERMINAL_SYNC_INTERVAL_MS } from './terminalSync';
import type { TerminalSessionInfo } from './types';

function session(
  id = 'session-1',
  createdAt = 1,
  options: Partial<TerminalSessionInfo> = {},
): TerminalSessionInfo {
  return {
    id,
    pid: createdAt,
    shell: '/bin/bash',
    cwd: '/tmp',
    createdAt,
    lastActivityAt: createdAt,
    attached: 0,
    alive: true,
    exitCode: null,
    ...options,
  };
}

describe('sameTerminalSessions', () => {
  it('treats two empty lists as unchanged', () => {
    expect(sameTerminalSessions([], [])).toBe(true);
  });

  it('treats the same sessions in the same order as unchanged', () => {
    const previous = [session('one', 1), session('two', 2, { alive: false, exitCode: 0 })];
    const next = previous.map((item) => ({ ...item }));

    expect(sameTerminalSessions(previous, next)).toBe(true);
  });

  it('ignores an attached-count change', () => {
    expect(
      sameTerminalSessions([session('one', 1)], [session('one', 1, { attached: 2 })]),
    ).toBe(true);
  });

  it.each<[string, TerminalSessionInfo, TerminalSessionInfo]>([
    ['id', session('one', 1), session('two', 1)],
    ['alive', session('one', 1), session('one', 1, { alive: false, exitCode: 0 })],
    ['cwd', session('one', 1), session('one', 1, { cwd: '/home' })],
    ['createdAt', session('one', 1), session('one', 2)],
  ])('reports a changed %s', (_field, before, after) => {
    expect(sameTerminalSessions([before], [after])).toBe(false);
  });

  it('reports an added or removed session', () => {
    const one = session('one', 1);
    const two = session('two', 2);

    expect(sameTerminalSessions([one], [one, two])).toBe(false);
    expect(sameTerminalSessions([one, two], [one])).toBe(false);
  });

  it('reports a reordered list', () => {
    const one = session('one', 1);
    const two = session('two', 2);

    expect(sameTerminalSessions([one, two], [two, one])).toBe(false);
  });
});

describe('TERMINAL_SYNC_INTERVAL_MS', () => {
  it('reconciles every five seconds', () => {
    expect(TERMINAL_SYNC_INTERVAL_MS).toBe(5_000);
  });
});
