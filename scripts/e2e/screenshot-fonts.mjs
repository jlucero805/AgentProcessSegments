import { sleep as defaultSleep } from './sleep.mjs';

// Bundled-font readiness for the committed screenshots.
//
// The SPA ships Inter and JetBrains Mono plus the Noto symbol subsets from
// src/web/public/fonts and declares every face with `font-display: block`, so
// page text resolves to a committed asset instead of a host font package.
// `font-display: block` still hides text while the face loads (and gives up
// after three seconds), so a capture taken too early can rasterize the fallback
// stack, or nothing, and change the committed bytes. Before every shot the
// capture explicitly loads the declared weights/styles, waits for the
// document's fonts to settle, and requires every declared face to report
// `loaded`.
//
// The face list is the gate, not `document.fonts.check()`: `check()` returns
// true when no `@font-face` matches the family (an unavailable system font
// counts as "already loaded"), so a renamed family or a dropped rule would pass
// silently. `check()` is still reported in the failure message because it is the
// cheapest way to show what the browser believed.
export const CAPTURE_FONT_FACES = Object.freeze([
  {
    family: 'Inter',
    sources: Object.freeze(['/fonts/InterVariable.woff2', '/fonts/InterVariable-Italic.woff2']),
    faces: Object.freeze([
      { style: 'normal', weight: '100 900', query: '16px "Inter"' },
      { style: 'italic', weight: '100 900', query: 'italic 16px "Inter"' },
    ]),
  },
  {
    family: 'JetBrains Mono',
    sources: Object.freeze([
      '/fonts/JetBrainsMono-Regular.woff2',
      '/fonts/JetBrainsMono-Bold.woff2',
    ]),
    faces: Object.freeze([
      { style: 'normal', weight: '400', query: '400 16px "JetBrains Mono"' },
      { style: 'normal', weight: '700', query: '700 16px "JetBrains Mono"' },
    ]),
  },
  {
    // The unicode-range on these faces excludes the default space, so the gate
    // must ask for a glyph the face declares; otherwise it never loads.
    family: 'Noto Sans Symbols 2',
    sources: Object.freeze(['/fonts/NotoSansSymbols2-Regular.woff2']),
    text: '☰✎⏸',
    faces: Object.freeze([
      { style: 'normal', weight: '400', query: '400 16px "Noto Sans Symbols 2"' },
    ]),
  },
  {
    family: 'Noto Sans Math',
    sources: Object.freeze(['/fonts/NotoSansMath-Regular.woff2']),
    text: '⤢⤡↳',
    faces: Object.freeze([
      { style: 'normal', weight: '400', query: '400 16px "Noto Sans Math"' },
    ]),
  },
]);

export const CAPTURE_FONT_TIMEOUT_MS = 15_000;
export const CAPTURE_FONT_POLL_MS = 50;

function normalized(value) {
  return String(value ?? '')
    .replace(/["']/g, '')
    .trim()
    .toLowerCase();
}

/**
 * Ask the document to load every declared face.
 *
 * Kept self-contained because Puppeteer serializes this function for
 * `page.evaluate`; it must not read module-scope bindings. The declarations in
 * styles.css are the source of truth, and loading them explicitly makes the
 * italic and bold faces ready even when the current page does not use them.
 */
export async function loadCaptureFonts(families, doc = globalThis.document) {
  const fonts = doc?.fonts;
  if (typeof fonts?.load !== 'function') return;
  const requests = families.flatMap((family) =>
    family.faces.map((face) => ({ query: face.query, text: family.text })),
  );
  await Promise.allSettled(
    requests.map(({ query, text }) =>
      Promise.resolve().then(() => (text ? fonts.load(query, text) : fonts.load(query))),
    ),
  );
}

/**
 * Read the document's font-loading state for one family.
 *
 * Kept self-contained because Puppeteer serializes this function for
 * `page.evaluate`; it must not read module-scope bindings. `doc` is injectable
 * so the unit test can supply a fake FontFaceSet.
 */
export function readCaptureFontState(spec, doc = globalThis.document) {
  const family = typeof spec === 'string' ? spec : (spec?.family ?? '');
  const text = typeof spec === 'string' ? undefined : spec?.text;
  const normalize = (value) =>
    String(value ?? '')
      .replace(/["']/g, '')
      .trim()
      .toLowerCase();
  const wanted = normalize(family);
  const fonts = doc?.fonts;
  const status = typeof fonts?.status === 'string' ? fonts.status : 'unavailable';
  const faces = [];
  if (fonts && typeof fonts[Symbol.iterator] === 'function') {
    for (const face of fonts) {
      if (typeof face?.family !== 'string') continue;
      if (normalize(face.family) !== wanted) continue;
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
      const query = `16px "${family}"`;
      check = (text ? fonts.check(query, text) : fonts.check(query)) === true;
    } catch {
      check = null;
    }
  }
  return { family, status, faces, check };
}

function missingFaces(state, family) {
  return family.faces.filter(
    (expected) =>
      !(state?.faces ?? []).some(
        (face) =>
          face.status === 'loaded' &&
          normalized(face.style) === normalized(expected.style) &&
          normalized(face.weight) === normalized(expected.weight),
      ),
  );
}

function isReady(state, family) {
  return state?.status === 'loaded' && missingFaces(state, family).length === 0;
}

function faceText(face) {
  return `${face.style} ${face.weight} ${face.status}`;
}

function describeStates(states, families) {
  const lines = ['screenshots: the bundled capture fonts never became ready'];
  for (const family of families) {
    const state = (states ?? []).find(
      (candidate) => normalized(candidate?.family) === normalized(family.family),
    );
    const faces = (state?.faces ?? []).map(faceText).join(', ');
    const missing = missingFaces(state, family)
      .map((face) => `${face.style} ${face.weight}`)
      .join(', ');
    lines.push(`  ${family.family}:`);
    lines.push(`    document.fonts.status: ${state?.status ?? 'unavailable'}`);
    lines.push(`    faces: ${faces === '' ? 'none' : faces}`);
    lines.push(
      `    document.fonts.check('16px "${family.family}"'): ${
        state?.check === null || state?.check === undefined ? 'unavailable' : state.check
      }`,
    );
    lines.push(`    expected sources: ${family.sources.join(', ')}`);
    if (missing !== '') lines.push(`    missing faces: ${missing}`);
  }
  lines.push(
    '  run `npm run build` and check that src/web/dist/fonts/ holds those files,',
    '  then check the @font-face blocks at the top of src/web/src/styles.css.',
  );
  return lines.join('\n');
}

/**
 * Wait until every declared face of every bundled family and the document's
 * font set have settled.
 *
 * `sleep` and `now` are injectable so the unit test proves the polling and the
 * timeout without waiting out the real budget.
 */
export async function waitForCaptureFonts(
  page,
  {
    families = CAPTURE_FONT_FACES,
    timeoutMs = CAPTURE_FONT_TIMEOUT_MS,
    pollMs = CAPTURE_FONT_POLL_MS,
    now = () => Date.now(),
    sleep = defaultSleep,
  } = {},
) {
  const deadline = now() + Math.max(0, timeoutMs);
  let states = [];

  try {
    await page.evaluate(loadCaptureFonts, families);
  } catch (error) {
    throw new Error(
      `${describeStates([], families)}\n  loading the font faces failed: ${
        error instanceof Error ? error.message : String(error)
      }`,
      { cause: error },
    );
  }

  for (;;) {
    try {
      states = await Promise.all(
        families.map((family) =>
          page.evaluate(readCaptureFontState, { family: family.family, text: family.text }),
        ),
      );
    } catch (error) {
      throw new Error(
        `${describeStates([], families)}\n  reading the font state failed: ${
          error instanceof Error ? error.message : String(error)
        }`,
        { cause: error },
      );
    }
    if (families.every((family, index) => isReady(states[index], family))) return states;
    if (now() >= deadline) break;
    await sleep(pollMs);
  }

  throw new Error(describeStates(states, families));
}
