import { fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import type { ChatMessage } from './chat';
import { TerminalTranscript } from './TerminalTranscript';

function message(id: string, parts: ChatMessage['parts']): ChatMessage {
  return { id, role: 'assistant', parts, createdAt: new Date(0) };
}

describe('TerminalTranscript', () => {
  it('renders prompts, tools, errors, and pauses with terminal tones', () => {
    render(
      <TerminalTranscript
        messages={[
          { id: 'u1', role: 'user', parts: [{ type: 'text', text: 'hello' }], createdAt: new Date(0) },
          message('a1', [
            { type: 'text', text: 'working' },
            { type: 'tool', id: 't1', name: 'aps_read', input: '' },
            { type: 'text', text: '⚠ failed' },
            { type: 'text', text: '⏸ paused' },
          ]),
        ]}
      />,
    );

    expect(screen.getByText('$ hello')).toHaveClass('text-emerald-300');
    expect(screen.getByText('working')).toHaveClass('text-zinc-300');
    expect(screen.getByText('▸ aps_read')).toHaveClass('text-zinc-500');
    expect(screen.getByText('⚠ failed')).toHaveClass('text-red-400');
    expect(screen.getByText('⏸ paused')).toHaveClass('text-amber-300');
    expect(screen.getByTestId('terminal-transcript')).toHaveClass('font-mono');
  });

  it('shows the empty state and the truncation notice', () => {
    const { rerender } = render(<TerminalTranscript messages={[]} />);
    expect(screen.getByText('No messages yet.')).toBeInTheDocument();

    const many = Array.from({ length: 1002 }, (_, index) => ({
      id: `u${index}`,
      role: 'user' as const,
      parts: [{ type: 'text' as const, text: `line ${index}` }],
      createdAt: new Date(0),
    }));
    rerender(<TerminalTranscript messages={many} />);

    expect(screen.getByText(/2 earlier lines hidden/)).toBeInTheDocument();
    expect(screen.queryByText('$ line 0')).not.toBeInTheDocument();
    expect(screen.getByText('$ line 1001')).toBeInTheDocument();
  });

  it('follows new output only while pinned to the bottom', () => {
    const first = message('a1', [{ type: 'text', text: 'one' }]);
    const second = message('a2', [{ type: 'text', text: 'two' }]);
    const third = message('a3', [{ type: 'text', text: 'three' }]);
    const { rerender } = render(<TerminalTranscript messages={[first]} />);
    const scroller = screen.getByTestId('terminal-transcript');
    let scrollTop = 0;
    Object.defineProperty(scroller, 'scrollHeight', { configurable: true, get: () => 100 });
    Object.defineProperty(scroller, 'clientHeight', { configurable: true, get: () => 50 });
    Object.defineProperty(scroller, 'scrollTop', {
      configurable: true,
      get: () => scrollTop,
      set: (value: number) => {
        scrollTop = value;
      },
    });

    rerender(<TerminalTranscript messages={[first, second]} />);
    expect(scrollTop).toBe(100);

    scrollTop = 0;
    fireEvent.scroll(scroller);
    rerender(<TerminalTranscript messages={[first, second, third]} />);
    expect(scrollTop).toBe(0);
  });
});
