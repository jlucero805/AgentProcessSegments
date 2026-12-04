// Capture-only paint stabilization for scripts/screenshots.mjs.
//
// The committed screenshots must be byte-identical when the staged data and
// product content have not changed. The fixture clock handles timestamps, but
// interactive paint still leaks into the image: an auto-focused input blinks a
// caret, a clicked control keeps its focus, and CSS transitions keep moving
// between runs. This module blurs focus, clears selection, and disables
// carets, animations, and transitions immediately before the shot. It changes
// nothing in the app and leaves the visible content intact.
//
// The module is deliberately Puppeteer-free so its unit test needs no browser,
// Chrome, or built SPA. `page` is the small Puppeteer surface the helpers use.

/** The capture stylesheet. Keep it content-free: it must not hide UI. */
export const CAPTURE_STABILITY_CSS = `*,
*::before,
*::after {
  caret-color: transparent !important;
  animation: none !important;
  transition: none !important;
}

html {
  scroll-behavior: auto !important;
}`;

/**
 * Apply the capture state to one document.
 *
 * `page.evaluate` serializes this function, so it must stay self-contained:
 * no imports, no module-scope constants, and no helper references. The CSS is
 * passed in for that reason.
 *
 * @param {string} css Capture stylesheet.
 * @param {Document} [doc] Document to stabilize; defaults to the page document.
 */
export function stabilizeDocument(css, doc = globalThis.document) {
  const styleId = 'aps-capture-stability';
  const active = doc.activeElement;
  if (active && active !== doc.body && typeof active.blur === 'function') {
    active.blur();
  }

  const selection = typeof doc.getSelection === 'function' ? doc.getSelection() : null;
  if (selection && typeof selection.removeAllRanges === 'function') {
    selection.removeAllRanges();
  }

  let style = doc.getElementById(styleId);
  if (!style) {
    style = doc.createElement('style');
    style.id = styleId;
    doc.head.appendChild(style);
  }
  style.textContent = css;
}

/**
 * Stabilize the page and wait for two animation frames so the blur, selection
 * clear, and stylesheet change have painted before the caller screenshots.
 *
 * @param {object} page Puppeteer-like page.
 */
export async function stabilizePage(page) {
  await page.evaluate(stabilizeDocument, CAPTURE_STABILITY_CSS);
  await page.evaluate(
    () =>
      new Promise((resolve) => {
        globalThis.requestAnimationFrame(() => globalThis.requestAnimationFrame(resolve));
      }),
  );
}

/**
 * Capture one stable screenshot. This is the only place that should call
 * `page.screenshot`; every committed image goes through it.
 *
 * @param {object} page Puppeteer-like page.
 * @param {string} target Destination PNG path.
 */
export async function captureStableShot(page, target) {
  await stabilizePage(page);
  await page.screenshot({ path: target, captureBeyondViewport: false });
}
