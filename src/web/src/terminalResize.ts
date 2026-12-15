import type { FitAddon } from '@xterm/addon-fit';
import type { Terminal } from '@xterm/xterm';
import { recordTerminalSize } from './terminalMetrics';

export interface ResizeAuthorityInput {
  container: HTMLElement;
  term: Pick<Terminal, 'cols' | 'rows'>;
  fit: Pick<FitAddon, 'fit'>;
  send: (value: unknown) => void;
  canAct: () => boolean;
}

export interface ResizeAuthority {
  resize(): void;
  claim(): void;
  attach(): void;
  detach(): void;
}

/**
 * One resize-authority rule for every PTY surface: fit, publish the measured
 * size, and tell the PTY only while this surface is allowed to act. The
 * surface supplies the gate (window focus for the desktop panel, window focus
 * and not disabled for the request drawer) and its socket send wrapper, while
 * this factory owns the event wiring and the matching teardown.
 */
export function createResizeAuthority({
  container,
  term,
  fit,
  send,
  canAct,
}: ResizeAuthorityInput): ResizeAuthority {
  const resize = (): void => {
    if (!canAct()) return;
    try {
      fit.fit();
      recordTerminalSize(container, term);
      send({ type: 'resize', cols: term.cols, rows: term.rows });
    } catch {
      // Ignore a resize before layout.
    }
  };
  const claim = (): void => {
    if (!canAct()) return;
    try {
      fit.fit();
      recordTerminalSize(container, term);
    } catch {
      // Ignore a focus before layout.
    }
    send({ type: 'focus', cols: term.cols, rows: term.rows });
  };
  const onVisibilityChange = (): void => {
    claim();
  };
  let observer: ResizeObserver | null = null;

  return {
    resize,
    claim,
    attach(): void {
      observer = new ResizeObserver(resize);
      observer.observe(container);
      window.addEventListener('resize', resize);
      window.addEventListener('focus', claim);
      document.addEventListener('visibilitychange', onVisibilityChange);
    },
    detach(): void {
      observer?.disconnect();
      observer = null;
      window.removeEventListener('resize', resize);
      window.removeEventListener('focus', claim);
      document.removeEventListener('visibilitychange', onVisibilityChange);
    },
  };
}
