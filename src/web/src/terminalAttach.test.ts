import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  decodeTerminalFrame,
  isFocusedWindow,
  MISSING_SESSION_ERROR,
  shouldResetBuffer,
  terminalWsUrl,
} from './terminalAttach';
import type { TerminalSessionInfo } from './types';

const session: TerminalSessionInfo = {
  id: 'session-1',
  pid: 1,
  shell: '/bin/bash',
  cwd: '/tmp',
  createdAt: 1,
  lastActivityAt: 1,
  attached: 0,
  alive: true,
  exitCode: null,
};

afterEach(() => {
  vi.restoreAllMocks();
  Reflect.deleteProperty(document, 'visibilityState');
});

describe('terminalWsUrl', () => {
  it('builds an unsized URL with only sessionId', () => {
    expect(terminalWsUrl('session-1')).toBe(
      `ws://${window.location.host}/ws/terminal?sessionId=session-1`,
    );
  });

  it('appends cols and rows in a stable order when sizing is requested', () => {
    expect(terminalWsUrl('session 1', { cols: 120, rows: 40 })).toBe(
      `ws://${window.location.host}/ws/terminal?sessionId=session+1&cols=120&rows=40`,
    );
  });
});

describe('isFocusedWindow', () => {
  it('requires both a visible tab and keyboard focus', () => {
    Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'visible' });
    const hasFocus = vi.spyOn(document, 'hasFocus').mockReturnValue(true);
    expect(isFocusedWindow()).toBe(true);

    hasFocus.mockReturnValue(false);
    expect(isFocusedWindow()).toBe(false);

    Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'hidden' });
    hasFocus.mockReturnValue(true);
    expect(isFocusedWindow()).toBe(false);
  });
});

describe('decodeTerminalFrame', () => {
  it('classifies every protocol frame', () => {
    expect(decodeTerminalFrame(JSON.stringify({ t: 'data', data: 'hello' }))).toEqual({
      t: 'data',
      data: 'hello',
    });
    expect(decodeTerminalFrame(JSON.stringify({ t: 'buffer', data: 'old' }))).toEqual({
      t: 'buffer',
      data: 'old',
    });
    expect(decodeTerminalFrame(JSON.stringify({ t: 'ready', session }))).toEqual({
      t: 'ready',
      session,
    });
    expect(decodeTerminalFrame(JSON.stringify({ t: 'ready' }))).toEqual({ t: 'ready' });
    expect(decodeTerminalFrame(JSON.stringify({ t: 'error', message: MISSING_SESSION_ERROR }))).toEqual({
      t: 'error',
      message: MISSING_SESSION_ERROR,
    });
    expect(decodeTerminalFrame(JSON.stringify({ t: 'error' }))).toEqual({ t: 'error' });
    expect(decodeTerminalFrame(JSON.stringify({ t: 'exit', code: 2 }))).toEqual({
      t: 'exit',
      code: 2,
    });
    expect(decodeTerminalFrame(JSON.stringify({ t: 'exit' }))).toEqual({
      t: 'exit',
      code: null,
    });
    expect(decodeTerminalFrame(JSON.stringify({ t: 'closed', code: 1000 }))).toEqual({
      t: 'closed',
      code: 1000,
    });
    expect(decodeTerminalFrame(JSON.stringify({ t: 'closed' }))).toEqual({
      t: 'closed',
      code: null,
    });
  });

  it('maps malformed and structurally invalid frames to unknown without throwing', () => {
    for (const raw of [
      '{not json',
      'null',
      '[]',
      '"ready"',
      JSON.stringify({}),
      JSON.stringify({ t: 'future-frame' }),
      JSON.stringify({ t: 'data' }),
      JSON.stringify({ t: 'data', data: 42 }),
      JSON.stringify({ t: 'buffer', data: null }),
    ]) {
      expect(decodeTerminalFrame(raw)).toEqual({ t: 'unknown' });
    }
  });

  it('normalizes non-numeric exit and closed codes to null', () => {
    expect(decodeTerminalFrame(JSON.stringify({ t: 'exit', code: '2' }))).toEqual({
      t: 'exit',
      code: null,
    });
    expect(decodeTerminalFrame(JSON.stringify({ t: 'closed', code: 'gone' }))).toEqual({
      t: 'closed',
      code: null,
    });
  });

  it('does not apply surface fallback error copy', () => {
    expect(decodeTerminalFrame(JSON.stringify({ t: 'error', message: 42 }))).toEqual({
      t: 'error',
    });
    expect(MISSING_SESSION_ERROR).toBe('terminal session not found');
  });
});

describe('shouldResetBuffer', () => {
  it('resets only when this terminal already showed output', () => {
    expect(shouldResetBuffer(false)).toBe(false);
    expect(shouldResetBuffer(true)).toBe(true);
  });
});
