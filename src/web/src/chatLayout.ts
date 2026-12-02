export type ChatView = 'chat' | 'terminal' | 'agent';

export interface ChatLayout {
  view: ChatView;
  height: number;
}

/** Per-browser chat presentation preference. Fullscreen is deliberately not stored. */
export const CHAT_LAYOUT_STORAGE_KEY = 'aps-chat-layout:v1';
export const CHAT_MIN_HEIGHT = 240;
export const CHAT_DEFAULT_HEIGHT = 416;
export const CHAT_MAX_HEIGHT = 720;

export const DEFAULT_CHAT_LAYOUT: ChatLayout = {
  view: 'chat',
  height: CHAT_DEFAULT_HEIGHT,
};

type LayoutStorage = Pick<Storage, 'getItem'> | null | undefined;
type WritableLayoutStorage = Pick<Storage, 'setItem'> | null | undefined;

function browserStorage(): Storage | null {
  try {
    return window.localStorage;
  } catch {
    return null;
  }
}

/** Coerce a stored or dragged value into the supported desktop height range. */
export function clampChatHeight(value: unknown): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return CHAT_DEFAULT_HEIGHT;
  return Math.min(CHAT_MAX_HEIGHT, Math.max(CHAT_MIN_HEIGHT, Math.round(value)));
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function parseChatView(value: unknown): ChatView {
  return value === 'terminal' || value === 'agent' ? value : 'chat';
}

/** Read the stored preference, falling back field-by-field on malformed data. */
export function readChatLayout(storage: LayoutStorage = browserStorage()): ChatLayout {
  if (!storage) return { ...DEFAULT_CHAT_LAYOUT };
  try {
    const raw = storage.getItem(CHAT_LAYOUT_STORAGE_KEY);
    if (!raw) return { ...DEFAULT_CHAT_LAYOUT };
    const parsed: unknown = JSON.parse(raw);
    if (!isRecord(parsed)) return { ...DEFAULT_CHAT_LAYOUT };
    return {
      view: parseChatView(parsed.view),
      height: clampChatHeight(parsed.height),
    };
  } catch {
    return { ...DEFAULT_CHAT_LAYOUT };
  }
}

/** Persist the preference; private-mode or quota failures must not break the chat. */
export function saveChatLayout(
  layout: ChatLayout,
  storage: WritableLayoutStorage = browserStorage(),
): void {
  if (!storage) return;
  try {
    storage.setItem(
      CHAT_LAYOUT_STORAGE_KEY,
      JSON.stringify({
        view: parseChatView(layout.view),
        height: clampChatHeight(layout.height),
      }),
    );
  } catch {
    // Storage is best-effort; the chat keeps working for this page load.
  }
}
