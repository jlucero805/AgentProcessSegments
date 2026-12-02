import { useEffect, useRef } from 'react';
import {
  formatAgentLogText,
  formatAgentLogTimestamp,
  fullAgentLogTimestamp,
  type AgentLogState,
} from './agentLog';
import { HARNESS_LABELS } from './types';
import { cn } from './ui';

const PINNED_SLOP_PX = 24;

/** Live raw CLI scrollback: timestamps, harness, stream, and pretty JSON. */
export function AgentLogTranscript({ log }: { log: AgentLogState }) {
  const scrollerRef = useRef<HTMLDivElement>(null);
  const pinnedRef = useRef(true);
  const { entries, hidden } = log;

  useEffect(() => {
    const scroller = scrollerRef.current;
    if (!scroller || !pinnedRef.current) return;
    scroller.scrollTop = scroller.scrollHeight;
  }, [entries]);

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
      aria-label="Agent log"
      aria-live="polite"
      data-testid="agent-log-transcript"
      onScroll={onScroll}
      className="min-h-0 flex-1 overflow-y-auto overscroll-contain bg-zinc-950 px-3 py-3 font-mono text-[11px] leading-relaxed"
    >
      {hidden > 0 ? (
        <p className="mb-2 text-zinc-600">
          … {hidden} earlier line{hidden === 1 ? '' : 's'} hidden
        </p>
      ) : null}
      {entries.length === 0 ? (
        <p className="py-8 text-center font-sans text-xs text-zinc-600">
          No live agent output. This view shows raw CLI events for the current turn only.
        </p>
      ) : (
        entries.map((entry) => (
          <div
            key={entry.id}
            data-testid="agent-log-line"
            data-stream={entry.stream}
            className="mb-1 whitespace-pre-wrap break-words"
          >
            <span className="text-zinc-600" title={fullAgentLogTimestamp(entry.ts)}>
              {formatAgentLogTimestamp(entry.ts)}
            </span>{' '}
            <span className="text-zinc-500">{HARNESS_LABELS[entry.harness]}</span>{' '}
            <span
              className={cn(
                'font-semibold',
                entry.stream === 'stderr' ? 'text-amber-400' : 'text-blue-400',
              )}
            >
              {entry.stream}
            </span>{' '}
            <span className={entry.stream === 'stderr' ? 'text-amber-200' : 'text-zinc-300'}>
              {formatAgentLogText(entry.text)}
            </span>
          </div>
        ))
      )}
    </div>
  );
}
