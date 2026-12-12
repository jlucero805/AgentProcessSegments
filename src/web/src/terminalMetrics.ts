import type { Terminal } from '@xterm/xterm';

/**
 * Publish the fitted terminal size for the screenshot capture. The capture
 * staged its PTY at a fixed width, so a font with wider cells must not silently
 * wrap that output; `data-cols`/`data-rows` let the capture prove the fit.
 */
export function recordTerminalSize(
  container: HTMLElement,
  term: Pick<Terminal, 'cols' | 'rows'>,
): void {
  container.dataset.cols = String(term.cols);
  container.dataset.rows = String(term.rows);
}
