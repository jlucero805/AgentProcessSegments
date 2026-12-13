import { FitAddon } from '@xterm/addon-fit';
import { Terminal, type ITerminalOptions } from '@xterm/xterm';
import { MONO_FONT_SIZE, MONO_FONT_STACK, MONO_LINE_HEIGHT } from './fonts';
import { recordTerminalSize } from './terminalMetrics';

/**
 * One rendering configuration for every PTY surface. The desktop panel and the
 * request drawer must agree on the font, cursor, scrollback, and theme so a
 * tweak in one place cannot make their rendering or screenshots drift apart.
 */
export const TERMINAL_OPTIONS: ITerminalOptions = {
  cursorBlink: true,
  fontFamily: MONO_FONT_STACK,
  fontSize: MONO_FONT_SIZE,
  lineHeight: MONO_LINE_HEIGHT,
  fontWeight: '400',
  fontWeightBold: '700',
  scrollback: 5000,
  theme: {
    background: '#09090b',
    foreground: '#d4d4d8',
    cursor: '#a1a1aa',
    selectionBackground: '#3f3f46',
  },
};

/**
 * Create, fit, and open one terminal for a mounted container. The initial fit is
 * best-effort because a surface can mount while its height is still settling;
 * focus, font remeasurement, sockets, and disposal stay with the caller.
 */
export function createTerminal(container: HTMLElement): { term: Terminal; fit: FitAddon } {
  const term = new Terminal(TERMINAL_OPTIONS);
  const fit = new FitAddon();
  term.loadAddon(fit);
  term.open(container);
  try {
    fit.fit();
    recordTerminalSize(container, term);
  } catch {
    // The surface may mount while its height is still settling.
  }
  return { term, fit };
}
