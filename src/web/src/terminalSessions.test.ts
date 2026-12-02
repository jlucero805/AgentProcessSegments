import { describe, expect, it } from 'vitest';
import { terminalBadge } from './terminalSessions';

describe('terminalBadge', () => {
  it('has no count when there are no sessions', () => {
    expect(terminalBadge({ sessions: 0, alive: 0, exited: 0 })).toEqual({
      label: 'Terminal',
      description: 'Terminal: no sessions',
    });
    expect(terminalBadge({})).toEqual({
      label: 'Terminal',
      description: 'Terminal: no sessions',
    });
  });

  it('shows only the live count when no session has exited', () => {
    expect(terminalBadge({ sessions: 2, alive: 2, exited: 0 })).toEqual({
      label: 'Terminal (2)',
      description: 'Terminal: 2 live',
    });
  });

  it('names exited sessions alongside live ones', () => {
    expect(terminalBadge({ sessions: 3, alive: 2, exited: 1 })).toEqual({
      label: 'Terminal (2 live, 1 exited)',
      description: 'Terminal: 2 live, 1 exited',
    });
  });

  it('shows exited sessions even when no shell is live', () => {
    expect(terminalBadge({ sessions: 2, alive: 0, exited: 2 })).toEqual({
      label: 'Terminal (2 exited)',
      description: 'Terminal: 2 exited',
    });
  });

  it('falls back to the total when an older server omits the split counts', () => {
    expect(terminalBadge({ sessions: 3 })).toEqual({
      label: 'Terminal (3)',
      description: 'Terminal: 3 sessions',
    });
    expect(terminalBadge({ sessions: 1 })).toEqual({
      label: 'Terminal (1)',
      description: 'Terminal: 1 session',
    });
  });

  it('trusts the split counts over a stale total', () => {
    expect(terminalBadge({ sessions: 9, alive: 2, exited: 1 })).toEqual({
      label: 'Terminal (2 live, 1 exited)',
      description: 'Terminal: 2 live, 1 exited',
    });
  });
});
