import type { FitAddon } from '@xterm/addon-fit';
import type { Terminal } from '@xterm/xterm';

/**
 * The bundled monospace family. JetBrains Mono is committed under
 * `src/web/public/fonts/` and declared in `styles.css`; the public stack keeps
 * host families only as fallbacks for a missing asset or an uncovered glyph.
 * Two bundled symbol faces sit ahead of the host fallbacks so icons and arrows
 * (menu, rename, paused, maximize) never resolve from a host font package.
 */
export const MONO_FONT_FAMILY = 'JetBrains Mono';

/** Keep this in step with `tailwind.config.js`; `fontAssets.test.ts` pins both. */
export const MONO_FONT_STACK =
  "'JetBrains Mono', 'Noto Sans Symbols 2', 'Noto Sans Math', ui-monospace, SFMono-Regular, Menlo, Consolas, monospace";

export const MONO_FONT_SIZE = 12;
export const MONO_LINE_HEIGHT = 1.2;

/** Both committed faces. xterm can ask for either, so wait for both. */
const MONO_FONT_WEIGHTS = [400, 700] as const;

interface FontSource {
  load?: (font: string) => Promise<unknown>;
}

/**
 * Wait for the bundled mono faces before letting xterm measure a cell.
 *
 * xterm measures once when it opens and only remeasures on an option change, so
 * a terminal opened while the asset is still loading would keep the host
 * fallback's cell width even after the glyphs arrive. A missing FontFaceSet
 * (jsdom) or a failed load is best-effort: the fallback stack still works, and
 * the screenshot capture is the thing that fails loudly if the asset is gone.
 */
export async function waitForMonoFont(
  doc: { fonts?: FontSource } | undefined = globalThis.document,
): Promise<void> {
  const fonts = doc?.fonts;
  if (typeof fonts?.load !== 'function') return;
  await Promise.allSettled(
    MONO_FONT_WEIGHTS.map((weight) => fonts.load!(`${weight} ${MONO_FONT_SIZE}px "${MONO_FONT_FAMILY}"`)),
  );
}

/**
 * Force xterm's CharSizeService to measure the loaded family again.
 *
 * The option setter deliberately ignores an unchanged value, so toggling through
 * a different family is what triggers the measurement. Both assignments happen
 * before the next paint; the trailing `fit()` then applies the new cell width.
 */
export function remeasureTerminal(term: Terminal, fit: FitAddon): void {
  term.options.fontFamily = MONO_FONT_FAMILY;
  term.options.fontFamily = MONO_FONT_STACK;
  fit.fit();
}
