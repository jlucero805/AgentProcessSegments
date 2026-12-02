import { describe, expect, it } from 'vitest';
import {
  CHAT_DEFAULT_HEIGHT,
  CHAT_LAYOUT_STORAGE_KEY,
  CHAT_MAX_HEIGHT,
  CHAT_MIN_HEIGHT,
  DEFAULT_CHAT_LAYOUT,
  clampChatHeight,
  readChatLayout,
  saveChatLayout,
} from './chatLayout';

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

describe('chatLayout', () => {
  it('defaults to Chat and the default height', () => {
    expect(readChatLayout(memoryStorage())).toEqual(DEFAULT_CHAT_LAYOUT);
    expect(readChatLayout(null)).toEqual(DEFAULT_CHAT_LAYOUT);
  });

  it('round-trips a valid preference and clamps its height', () => {
    const storage = memoryStorage();
    saveChatLayout({ view: 'terminal', height: CHAT_MAX_HEIGHT + 100 }, storage);

    expect(readChatLayout(storage)).toEqual({
      view: 'terminal',
      height: CHAT_MAX_HEIGHT,
    });
    expect(JSON.parse(storage.value(CHAT_LAYOUT_STORAGE_KEY) ?? '{}')).toEqual({
      view: 'terminal',
      height: CHAT_MAX_HEIGHT,
    });
  });

  it('falls back field by field on malformed or unrecognized data', () => {
    expect(readChatLayout(memoryStorage({ [CHAT_LAYOUT_STORAGE_KEY]: 'not-json' }))).toEqual(
      DEFAULT_CHAT_LAYOUT,
    );
    expect(
      readChatLayout(memoryStorage({ [CHAT_LAYOUT_STORAGE_KEY]: '["terminal"]' })),
    ).toEqual(DEFAULT_CHAT_LAYOUT);
    expect(
      readChatLayout(
        memoryStorage({
          [CHAT_LAYOUT_STORAGE_KEY]: JSON.stringify({ view: 'unknown', height: 'tall' }),
        }),
      ),
    ).toEqual(DEFAULT_CHAT_LAYOUT);
    expect(
      readChatLayout(
        memoryStorage({
          [CHAT_LAYOUT_STORAGE_KEY]: JSON.stringify({ view: 'terminal', height: null }),
        }),
      ),
    ).toEqual({ view: 'terminal', height: CHAT_DEFAULT_HEIGHT });
  });

  it('clamps undefined, non-finite, and out-of-range heights', () => {
    expect(clampChatHeight(undefined)).toBe(CHAT_DEFAULT_HEIGHT);
    expect(clampChatHeight(Number.NaN)).toBe(CHAT_DEFAULT_HEIGHT);
    expect(clampChatHeight(Number.POSITIVE_INFINITY)).toBe(CHAT_DEFAULT_HEIGHT);
    expect(clampChatHeight(0)).toBe(CHAT_MIN_HEIGHT);
    expect(clampChatHeight(CHAT_MIN_HEIGHT - 1)).toBe(CHAT_MIN_HEIGHT);
    expect(clampChatHeight(CHAT_MAX_HEIGHT + 1)).toBe(CHAT_MAX_HEIGHT);
    expect(clampChatHeight(512.6)).toBe(513);
  });

  it('swallows read and write failures', () => {
    const denied = {
      getItem(): string {
        throw new Error('denied');
      },
      setItem(): void {
        throw new Error('denied');
      },
    };
    expect(readChatLayout(denied)).toEqual(DEFAULT_CHAT_LAYOUT);
    expect(() => saveChatLayout({ view: 'terminal', height: 500 }, denied)).not.toThrow();
  });
});
