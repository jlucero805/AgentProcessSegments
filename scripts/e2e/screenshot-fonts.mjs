// Bundled-font readiness for the committed screenshots.
//
// The SPA ships Inter from src/web/public/fonts and declares it with
// `font-display: block`, so page text resolves to the committed asset instead of
// a host font package. `font-display: block` still hides text for a moment while
// the face loads (and gives up after three seconds), so a capture taken too
// early can rasterize the fallback stack, or nothing, and change the committed
// bytes. Before every shot the capture waits for the document's fonts to settle
// and for the bundled face itself to report `loaded`.
//
// The face list is the gate, not `document.fonts.check()`: `check()` returns
// true when no `@font-face` matches the family (an unavailable system font
// counts as "already loaded"), so a renamed family or a dropped rule would pass
// silently. `check()` is still reported in the failure message because it is the
// cheapest way to show what the browser believed.
export const CAPTURE_FONT_FAMILY = 'Inter';

/** The faces index.html and styles.css must serve, in load order. */
export const CAPTURE_FONT_SOURCES = Object.freeze([
  '/fonts/InterVariable.woff2',
  '/fonts/InterVariable-Italic.woff2',
]);

export const CAPTURE_FONT_TIMEOUT_MS = 15_000;
export const CAPTURE_FONT_POLL_MS = 50;

/**
 * Read the document's font-loading state.
 *
 * Kept self-contained because Puppeteer serializes this function for
 * `page.evaluate`; it must not read module-scope bindings. `doc` is injectable
 * so the unit test can supply a fake FontFaceSet.
 */
export function readCaptureFontState(family, doc = globalThis.document) {
  const wanted = String(family ?? '')
    .replace(/["']/g, '')
    .trim()
    .toLowerCase();
  const fonts = doc?.fonts;
  const status = typeof fonts?.status === 'string' ? fonts.status : 'unavailable';
  const faces = [];
  if (fonts && typeof fonts[Symbol.iterator] === 'function') {
    for (const face of fonts) {
      if (typeof face?.family !== 'string') continue;
      const normalized = face.family.replace(/["']/g, '').trim().toLowerCase();
      if (normalized !== wanted) continue;
      faces.push({
        family: face.family,
        style: face.style,
        weight: face.weight,
        status: face.status,
      });
    }
  }
  let check = null;
  if (typeof fonts?.check === 'function') {
    try {
      check = fonts.check(`16px "${family}"`) === true;
    } catch {
      check = null;
    }
  }
  return { family, status, faces, check };
}

function isReady(state) {
  return state?.status === 'loaded' && (state.faces ?? []).some((face) => face.status === 'loaded');
}

function describeState(state, family, sources) {
  const faces = (state?.faces ?? [])
    .map((face) => `${face.style} ${face.weight} ${face.status}`)
    .join(', ');
  return [
    `screenshots: the bundled ${family} webfont never became ready`,
    `  document.fonts.status: ${state?.status ?? 'unavailable'}`,
    `  ${family} faces: ${faces === '' ? 'none' : faces}`,
    `  document.fonts.check('16px "${family}"'): ${state?.check === null ? 'unavailable' : state?.check}`,
    `  expected sources: ${sources.join(', ')}`,
    '  run `npm run build` and check that src/web/dist/fonts/ holds those files,',
    '  then check the @font-face blocks at the top of src/web/src/styles.css.',
  ].join('\n');
}

/**
 * Wait until the bundled face and the document's font set have settled.
 *
 * `sleep` and `now` are injectable so the unit test proves the polling and the
 * timeout without waiting out the real budget.
 */
export async function waitForCaptureFont(
  page,
  {
    family = CAPTURE_FONT_FAMILY,
    sources = CAPTURE_FONT_SOURCES,
    timeoutMs = CAPTURE_FONT_TIMEOUT_MS,
    pollMs = CAPTURE_FONT_POLL_MS,
    now = () => Date.now(),
    sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  } = {},
) {
  const deadline = now() + Math.max(0, timeoutMs);
  let state;

  for (;;) {
    try {
      state = await page.evaluate(readCaptureFontState, family);
    } catch (error) {
      throw new Error(
        `${describeState(null, family, sources)}\n  reading the font state failed: ${
          error instanceof Error ? error.message : String(error)
        }`,
        { cause: error },
      );
    }
    if (isReady(state)) return state;
    if (now() >= deadline) break;
    await sleep(pollMs);
  }

  throw new Error(describeState(state, family, sources));
}
