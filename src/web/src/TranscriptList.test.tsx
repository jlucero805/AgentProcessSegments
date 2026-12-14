import { render, screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { TranscriptList } from './TranscriptList';
import type { TranscriptMsg } from './types';

describe('TranscriptList', () => {
  const message: TranscriptMsg = {
    role: 'agent',
    kind: 'text',
    text: 'Saved output',
    ts: 1,
  };

  it('renders a running turn after the saved messages', () => {
    render(<TranscriptList transcript={[message]} liveText="Still working" />);

    const pending = screen.getByTestId('transcript-pending');
    expect(pending).toHaveTextContent('Still working');
    expect(pending).toHaveTextContent('working…');
    expect(pending).not.toHaveTextContent('Saved output');
    expect(screen.getByText('Saved output')).toBeInTheDocument();
    // The running turn is the last bubble, so it follows the saved one.
    expect(
      pending.compareDocumentPosition(screen.getByText('Saved output')) &
        Node.DOCUMENT_POSITION_PRECEDING,
    ).toBeTruthy();
  });

  it('renders the running turn when nothing is saved yet', () => {
    render(<TranscriptList transcript={[]} liveText="First token" />);

    expect(screen.getByTestId('transcript-pending')).toHaveTextContent('First token');
    expect(screen.queryByText('No agent output yet')).not.toBeInTheDocument();
  });

  it('renders no pending bubble without a running turn', () => {
    render(<TranscriptList transcript={[message]} />);

    expect(screen.queryByTestId('transcript-pending')).not.toBeInTheDocument();
    expect(screen.getByText('Saved output')).toBeInTheDocument();
  });

  it('treats blank running text as no running turn', () => {
    render(<TranscriptList transcript={[message]} liveText="   " />);

    expect(screen.queryByTestId('transcript-pending')).not.toBeInTheDocument();
  });

  it('renders a legacy tool name with the canonical aps identity', () => {
    render(
      <TranscriptList
        transcript={[
          {
            role: 'agent',
            kind: 'tool',
            text: 'mcp__harness__get_request',
            toolId: 't1',
            toolName: 'mcp__harness__get_request',
            toolInput: '{}',
            ts: 1,
          },
        ]}
      />,
    );

    expect(screen.getByText('mcp__aps__get_request')).toBeInTheDocument();
    expect(screen.queryByText('mcp__harness__get_request')).not.toBeInTheDocument();
  });
});
