import type { TerminalStatus } from './types';

export interface TerminalBadge {
  label: string;
  description: string;
}

type Counts = Pick<TerminalStatus, 'sessions' | 'alive' | 'exited'>;

function count(value: number | undefined): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? Math.max(0, Math.floor(value)) : null;
}

/**
 * Keep the sidebar badge honest about dead shells. Exited sessions stay listed until
 * closed, so name them instead of hiding them behind a total that looks live.
 */
export function terminalBadge(status: Counts): TerminalBadge {
  const alive = count(status.alive);
  const exited = count(status.exited);

  if (alive !== null && exited !== null) {
    if (alive === 0 && exited === 0) {
      return { label: 'Terminal', description: 'Terminal: no sessions' };
    }
    if (exited === 0) {
      return { label: `Terminal (${alive})`, description: `Terminal: ${alive} live` };
    }
    if (alive === 0) {
      return {
        label: `Terminal (${exited} exited)`,
        description: `Terminal: ${exited} exited`,
      };
    }
    return {
      label: `Terminal (${alive} live, ${exited} exited)`,
      description: `Terminal: ${alive} live, ${exited} exited`,
    };
  }

  // A pre-count server only has the total; keep the old shape instead of guessing.
  const total = count(status.sessions) ?? 0;
  if (total === 0) {
    return { label: 'Terminal', description: 'Terminal: no sessions' };
  }
  return {
    label: `Terminal (${total})`,
    description: `Terminal: ${total} ${total === 1 ? 'session' : 'sessions'}`,
  };
}
