// Capture-only paint freeze for the committed screenshots.
/* global requestAnimationFrame */
//
// The app is interactive: the new-cell wizard autofocuses its name field, the
// Knowledge base leaves the selected entry focused with a color transition, and
// loading states spin. Those are correct in the running product, but a capture
// taken at an arbitrary frame can include a caret, a mid-transition color, or a
// spinner at a different angle. Before every shot the capture blurs the active
// element, clears the selection, and disables carets, animations, and
// transitions, so two runs of the same build and fixture produce identical
// bytes. This is deliberately capture-only; it does not change product CSS.
//
// The same entry point waits for every bundled face first (see
// screenshot-fonts.mjs): text rasterized from the host fallback stack mid-load
// would change the committed bytes just as surely as a spinner would.
export const CAPTURE_STABILITY_CSS = `*,
*::before,
*::after {
  caret-color: transparent !important;
  animation: none !important;
  transition: none !important;
}
html { scroll-behavior: auto !important; }
`;

/**
 * Freeze paint state in a document.
 *
 * Kept self-contained because Puppeteer serializes this function for
 * `page.evaluate`; it must not read module-scope bindings. The style node is
 * reused so repeated captures do not append duplicate nodes.
 */
export function stabilizeDocument(css, doc = globalThis.document) {
  const active = doc?.activeElement;
  if (active && active !== doc.body && typeof active.blur === 'function') {
    active.blur();
  }

  const selection = typeof doc?.getSelection === 'function' ? doc.getSelection() : null;
  if (selection && typeof selection.removeAllRanges === 'function') {
    selection.removeAllRanges();
  }

  const head = doc?.head;
  if (!head) return;

  let style =
    typeof doc.getElementById === 'function' ? doc.getElementById('aps-capture-stability') : null;
  if (!style) {
    style = doc.createElement('style');
    style.id = 'aps-capture-stability';
    head.appendChild(style);
  }
  style.textContent = css;
}

/** Apply the freeze and let the browser paint the blurred, static document. */
export async function stabilizePage(page) {
  await page.evaluate(stabilizeDocument, CAPTURE_STABILITY_CSS);
  await page.evaluate(
    () =>
      new Promise((resolve) => {
        requestAnimationFrame(() => requestAnimationFrame(resolve));
      }),
  );
}

import { waitForCaptureFonts } from './screenshot-fonts.mjs';

/**
 * The sole screenshot entry point: fonts, paint freeze, the optional pre-shot
 * gate, then capture. A failing gate throws before `page.screenshot` runs.
 */
export async function captureStableShot(
  page,
  target,
  { fontTimeoutMs, beforeScreenshot } = {},
) {
  // Every shot follows a navigation, so the document is new each time and the
  // bundled faces have to be proven loaded again before these bytes are frozen.
  await waitForCaptureFonts(
    page,
    fontTimeoutMs === undefined ? {} : { timeoutMs: fontTimeoutMs },
  );
  await stabilizePage(page);
  if (typeof beforeScreenshot === 'function') await beforeScreenshot();
  await page.screenshot({ path: target, captureBeyondViewport: false });
}
