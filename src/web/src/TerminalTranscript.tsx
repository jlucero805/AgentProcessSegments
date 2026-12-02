import { useEffect, useMemo, useRef } from 'react';
import type { ChatMessage } from './chat';
import { terminalLines, type TerminalLineKind } from './terminal';
import { cn } from './ui';

const LINE_STYLES: Record<TerminalLineKind, string> = {
  prompt: 'text-emerald-300',
  output: 'text-zinc-300',
  tool: 'text-zinc-500',
  'tool-result': 'text-zinc-600',
  error: 'text-red-400',
  paused: 'text-amber-300',
};

const PINNED_SLOP_PX = 24;

export function TerminalTranscript({ messages }: { messages: ChatMessage[] }) {
  const { lines, hidden } = useMemo(() => terminalLines(messages), [messages]);
  const scrollerRef = useRef<HTMLDivElement>(null);
  const pinnedRef = useRef(true);

  useEffect(() => {
    const scroller = scrollerRef.current;
    if (!scroller || !pinnedRef.current) return;
    scroller.scrollTop = scroller.scrollHeight;
  }, [lines]);

  function onScroll(): void {
    const scroller = scrollerRef.current;
    if (!scroller) return;
    pinnedRef.current =
      scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight < PINNED_SLOP_PX;
  }

  return (
    <div
      ref={scrollerRef}
      role="log"
      aria-label="Terminal transcript"
      aria-live="polite"
      data-testid="terminal-transcript"
      onScroll={onScroll}
      className="min-h-0 flex-1 overflow-y-auto overscroll-contain bg-zinc-950 px-3 py-3 font-mono text-[11px] leading-relaxed"
    >
      {hidden > 0 ? (
        <p className="mb-2 text-zinc-600">
          … {hidden} earlier line{hidden === 1 ? '' : 's'} hidden
        </p>
      ) : null}
      {lines.length === 0 ? (
        <p className="py-8 text-center font-sans text-xs text-zinc-600">No messages yet.</p>
      ) : (
        lines.map((line) => (
          <div
            key={line.id}
            className={cn('whitespace-pre-wrap break-words', LINE_STYLES[line.kind])}
          >
            {line.text}
          </div>
        ))
      )}
    </div>
  );
}
