import { render, screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { AgentLogTranscript } from './AgentLogTranscript';
import { EMPTY_AGENT_LOG, appendAgentLogEntry, type AgentLogState } from './agentLog';

function withLines(
  lines: Array<{ text: string; stream?: 'stdout' | 'stderr'; harness?: 'claude' | 'opencode' }>,
): AgentLogState {
  let state = EMPTY_AGENT_LOG;
  for (const line of lines) {
    state = appendAgentLogEntry(state, {
      t: 'agent_log',
      harness: line.harness ?? 'claude',
      stream: line.stream ?? 'stdout',
      text: line.text,
      ts: Date.UTC(2026, 0, 2, 3, 4, 5),
    });
  }
  return state;
}

describe('AgentLogTranscript', () => {
  it('shows the live-only empty state', () => {
    render(<AgentLogTranscript log={EMPTY_AGENT_LOG} />);
    expect(screen.getByRole('log', { name: 'Agent log' })).toBeInTheDocument();
    expect(screen.getByText(/No live agent output/)).toBeInTheDocument();
  });

  it('renders timestamps, harness, stream labels, pretty JSON, and plain stderr', () => {
    render(
      <AgentLogTranscript
        log={withLines([
          { text: '{"type":"text","text":"hello"}' },
          { text: 'warn: no credentials', stream: 'stderr', harness: 'opencode' },
        ])}
      />,
    );

    const [jsonLine, stderrLine] = screen.getAllByTestId('agent-log-line');
    expect(jsonLine).toHaveTextContent('03:04:05');
    expect(jsonLine).toHaveTextContent('Claude Code');
    expect(jsonLine).toHaveTextContent('stdout');
    expect(jsonLine).toHaveTextContent('"type": "text"');

    expect(stderrLine).toHaveAttribute('data-stream', 'stderr');
    expect(stderrLine).toHaveTextContent('OpenCode');
    expect(stderrLine).toHaveTextContent('stderr');
    expect(stderrLine).toHaveTextContent('warn: no credentials');
  });

  it('strips terminal escape sequences from raw lines', () => {
    render(<AgentLogTranscript log={withLines([{ text: 'before\u001b[31mafter\u001b[0m' }])} />);
    expect(screen.getByTestId('agent-log-line')).toHaveTextContent('beforeafter');
    expect(screen.getByTestId('agent-log-transcript').textContent).not.toContain('\u001b');
  });

  it('reports lines dropped from the client scrollback', () => {
    render(<AgentLogTranscript log={{ ...EMPTY_AGENT_LOG, hidden: 3 }} />);
    expect(screen.getByText('… 3 earlier lines hidden')).toBeInTheDocument();
  });
});
