import type { FitAddon } from '@xterm/addon-fit';
import type { Terminal } from '@xterm/xterm';

/**
 * The bundled monospace family. JetBrains Mono is committed under
 * `src/web/public/fonts/` and declared in `styles.css`; the public stack keeps
 * host families only as fallbacks for a missing asset or an uncovered glyph.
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

/**
 * Wait for both committed mono weights, then remeasure and let the caller
 * publish the new size and tell the PTY. The caller owns the "still current"
 * check and `afterMeasure` because a surface can dispose or unmount while the
 * faces load; failures stay best-effort so the resize observer can retry.
 */
export function remeasureWhenReady(
  term: Terminal,
  fit: FitAddon,
  { isCurrent, afterMeasure }: { isCurrent: () => boolean; afterMeasure: () => void },
): Promise<void> {
  return waitForMonoFont().then(() => {
    if (!isCurrent()) return;
    try {
      remeasureTerminal(term, fit);
      afterMeasure();
    } catch {
      // The surface may still be settling; the resize observer retries.
    }
  });
}
