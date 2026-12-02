import type { ChatMessage } from './chat';

export type TerminalLineKind = 'prompt' | 'output' | 'tool' | 'tool-result' | 'error' | 'paused';

export interface TerminalLine {
  id: string;
  kind: TerminalLineKind;
  text: string;
}

/** Bound the DOM and the scrollback while keeping the newest output. */
export const TERMINAL_SCROLLBACK_LIMIT = 1000;

function textKind(text: string): 'output' | 'error' | 'paused' {
  const trimmed = text.trimStart();
  if (trimmed.startsWith('⚠')) return 'error';
  if (trimmed.startsWith('⏸')) return 'paused';
  return 'output';
}

function toolText(name: string, input: string): string {
  return input.trim() ? `▸ ${name} ${input}` : `▸ ${name}`;
}

/**
 * Flatten the chat parts into terminal lines. User prompts are marked with a
 * shell prefix; server-persisted errors and pauses keep their existing markers
 * but get a dedicated tone for the terminal renderer.
 */
export function terminalLines(
  messages: ChatMessage[],
  limit = TERMINAL_SCROLLBACK_LIMIT,
): { lines: TerminalLine[]; hidden: number } {
  const all: TerminalLine[] = [];
  let counter = 0;
  const push = (kind: TerminalLineKind, text: string): void => {
    counter += 1;
    all.push({ id: `terminal-${counter}`, kind, text });
  };

  for (const message of messages) {
    for (const part of message.parts) {
      if (part.type === 'text') {
        if (message.role === 'user') {
          push('prompt', `$ ${part.text}`);
        } else {
          push(textKind(part.text), part.text);
        }
        continue;
      }
      push('tool', toolText(part.name, part.input));
      if (part.result !== undefined) {
        push(part.error ? 'error' : 'tool-result', part.error ? `✗ ${part.result}` : `  ↳ ${part.result}`);
      }
    }
  }

  const safeLimit =
    typeof limit === 'number' && Number.isFinite(limit)
      ? Math.max(1, Math.floor(limit))
      : TERMINAL_SCROLLBACK_LIMIT;
  const hidden = Math.max(0, all.length - safeLimit);
  return {
    lines: hidden > 0 ? all.slice(hidden) : all,
    hidden,
  };
}
