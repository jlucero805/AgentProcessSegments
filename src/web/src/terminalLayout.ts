import type { TerminalSessionInfo } from './types';

export interface TerminalLayout {
  open: boolean;
  activeId: string | null;
}

/** Per-browser Terminal panel preference. Maximize is deliberately not stored. */
export const TERMINAL_LAYOUT_STORAGE_KEY = 'aps-terminal-layout:v1';

export const DEFAULT_TERMINAL_LAYOUT: TerminalLayout = {
  open: false,
  activeId: null,
};

type LayoutStorage = Pick<Storage, 'getItem'> | null | undefined;
type WritableLayoutStorage = Pick<Storage, 'setItem'> | null | undefined;
type ReadWriteLayoutStorage = Pick<Storage, 'getItem' | 'setItem'> | null | undefined;

function browserStorage(): Storage | null {
  try {
    return window.localStorage;
  } catch {
    return null;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function normalizeOpen(value: unknown): boolean {
  return value === true;
}

function normalizeActiveId(value: unknown): string | null {
  return typeof value === 'string' && value !== '' ? value : null;
}

/** Read the stored panel state, falling back field by field on malformed data. */
export function readTerminalLayout(storage: LayoutStorage = browserStorage()): TerminalLayout {
  if (!storage) return { ...DEFAULT_TERMINAL_LAYOUT };
  try {
    const raw = storage.getItem(TERMINAL_LAYOUT_STORAGE_KEY);
    if (!raw) return { ...DEFAULT_TERMINAL_LAYOUT };
    const parsed: unknown = JSON.parse(raw);
    if (!isRecord(parsed)) return { ...DEFAULT_TERMINAL_LAYOUT };
    return {
      open: normalizeOpen(parsed.open),
      activeId: normalizeActiveId(parsed.activeId),
    };
  } catch {
    return { ...DEFAULT_TERMINAL_LAYOUT };
  }
}

/** Persist the panel state; private-mode or quota failures must not break the panel. */
export function saveTerminalLayout(
  layout: TerminalLayout,
  storage: WritableLayoutStorage = browserStorage(),
): void {
  if (!storage) return;
  try {
    storage.setItem(
      TERMINAL_LAYOUT_STORAGE_KEY,
      JSON.stringify({
        open: normalizeOpen(layout.open),
        activeId: normalizeActiveId(layout.activeId),
      }),
    );
  } catch {
    // Storage is best-effort; the panel keeps working for this page load.
  }
}

/** Merge one field so App and the panel can own different parts of the record. */
export function updateTerminalLayout(
  patch: Partial<TerminalLayout>,
  storage: ReadWriteLayoutStorage = browserStorage(),
): void {
  saveTerminalLayout({ ...readTerminalLayout(storage), ...patch }, storage);
}

/**
 * Restore the session the user was on when it still exists. Otherwise prefer the
 * newest live session, then the newest exited one, so a dead shell cannot hide a
 * running one.
 */
export function pickTerminalSession(
  sessions: readonly TerminalSessionInfo[],
  preferredId: string | null,
): string | null {
  if (preferredId && sessions.some((session) => session.id === preferredId)) return preferredId;
  const alive = sessions.filter((session) => session.alive);
  const pool = alive.length > 0 ? alive : sessions;
  if (pool.length === 0) return null;
  return pool.reduce((newest, session) =>
    session.createdAt >= newest.createdAt ? session : newest,
  ).id;
}
