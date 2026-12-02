import { describe, expect, it } from 'vitest';
import type { TerminalSessionInfo } from './types';
import {
  DEFAULT_TERMINAL_LAYOUT,
  TERMINAL_LAYOUT_STORAGE_KEY,
  pickTerminalSession,
  readTerminalLayout,
  saveTerminalLayout,
  updateTerminalLayout,
} from './terminalLayout';

function memoryStorage(initial: Record<string, string> = {}) {
  const values = new Map(Object.entries(initial));
  return {
    getItem(key: string): string | null {
      return values.get(key) ?? null;
    },
    setItem(key: string, value: string): void {
      values.set(key, value);
    },
    value(key: string): string | null {
      return values.get(key) ?? null;
    },
  };
}

function session(
  id: string,
  createdAt: number,
  alive: boolean,
): TerminalSessionInfo {
  return {
    id,
    pid: createdAt,
    shell: '/bin/bash',
    cwd: '/tmp',
    createdAt,
    lastActivityAt: createdAt,
    attached: 0,
    alive,
    exitCode: alive ? null : 0,
  };
}

describe('terminalLayout', () => {
  it('defaults to a closed panel with no session', () => {
    expect(readTerminalLayout(memoryStorage())).toEqual(DEFAULT_TERMINAL_LAYOUT);
    expect(readTerminalLayout(null)).toEqual(DEFAULT_TERMINAL_LAYOUT);
  });

  it('round-trips a valid preference and normalizes bad fields', () => {
    const storage = memoryStorage();
    saveTerminalLayout({ open: true, activeId: 'session-2' }, storage);

    expect(readTerminalLayout(storage)).toEqual({ open: true, activeId: 'session-2' });
    expect(JSON.parse(storage.value(TERMINAL_LAYOUT_STORAGE_KEY) ?? '{}')).toEqual({
      open: true,
      activeId: 'session-2',
    });
  });

  it('falls back field by field on malformed or unrecognized data', () => {
    expect(readTerminalLayout(memoryStorage({ [TERMINAL_LAYOUT_STORAGE_KEY]: 'not-json' }))).toEqual(
      DEFAULT_TERMINAL_LAYOUT,
    );
    expect(
      readTerminalLayout(memoryStorage({ [TERMINAL_LAYOUT_STORAGE_KEY]: '["open"]' })),
    ).toEqual(DEFAULT_TERMINAL_LAYOUT);
    expect(
      readTerminalLayout(
        memoryStorage({
          [TERMINAL_LAYOUT_STORAGE_KEY]: JSON.stringify({ open: 'yes', activeId: 42 }),
        }),
      ),
    ).toEqual(DEFAULT_TERMINAL_LAYOUT);
    expect(
      readTerminalLayout(
        memoryStorage({ [TERMINAL_LAYOUT_STORAGE_KEY]: JSON.stringify({ open: true }) }),
      ),
    ).toEqual({ open: true, activeId: null });
    expect(
      readTerminalLayout(
        memoryStorage({ [TERMINAL_LAYOUT_STORAGE_KEY]: JSON.stringify({ activeId: '' }) }),
      ),
    ).toEqual({ open: false, activeId: null });
  });

  it('updates one field without clobbering the other', () => {
    const storage = memoryStorage();
    saveTerminalLayout({ open: true, activeId: 'session-1' }, storage);

    updateTerminalLayout({ activeId: 'session-2' }, storage);
    expect(readTerminalLayout(storage)).toEqual({ open: true, activeId: 'session-2' });

    updateTerminalLayout({ open: false }, storage);
    expect(readTerminalLayout(storage)).toEqual({ open: false, activeId: 'session-2' });
  });

  it('treats storage failures as best-effort', () => {
    const throwing = {
      getItem() {
        throw new Error('blocked');
      },
      setItem() {
        throw new Error('blocked');
      },
    };

    expect(readTerminalLayout(throwing)).toEqual(DEFAULT_TERMINAL_LAYOUT);
    expect(() => saveTerminalLayout({ open: true, activeId: 'x' }, throwing)).not.toThrow();
    expect(() => updateTerminalLayout({ open: true }, throwing)).not.toThrow();
  });

  it('restores the preferred session when it still exists', () => {
    const sessions = [session('old', 1, true), session('dead-new', 2, false)];

    expect(pickTerminalSession(sessions, 'old')).toBe('old');
    expect(pickTerminalSession(sessions, 'dead-new')).toBe('dead-new');
  });

  it('falls back to the newest live session, then the newest dead one', () => {
    const sessions = [
      session('live-old', 1, true),
      session('live-new', 3, true),
      session('dead-newest', 4, false),
    ];

    expect(pickTerminalSession(sessions, 'missing')).toBe('live-new');
    expect(pickTerminalSession(sessions, null)).toBe('live-new');
    expect(pickTerminalSession([session('dead-old', 1, false), session('dead-new', 2, false)], null)).toBe(
      'dead-new',
    );
    expect(pickTerminalSession([], null)).toBeNull();
  });
});
