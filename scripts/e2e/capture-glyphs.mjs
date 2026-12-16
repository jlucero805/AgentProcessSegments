// Capture-time proof that every visible character has a bundled glyph.
//
// The committed source/cmap guard cannot see strings that arrive from fixture
// or seeded data. Before each screenshot the capture scans the text that is
// actually painted, then rasterizes each distinct code point twice in a
// detached canvas: once with the exact bundled CSS families and once with a
// family that resolves to nothing. A glyph absent from every bundled face makes
// both canvases fall through to the same host/default face (DejaVu when it is
// installed, tofu or the browser default when it is not), so their pixels are
// identical. A glyph supplied by a bundled face renders differently.
//
// The page-evaluated functions here are kept self-contained because Puppeteer
// serializes their source: they must not read module-scope bindings.
/* global NodeFilter */

export const CAPTURE_GLYPH_FONT_SIZE = 48;
export const CAPTURE_GLYPH_CANVAS_SIZE = 128;
export const ABSENT_GLYPH_FAMILY = 'aps-capture-absent-glyph-family';

const NON_PAINTING = /[\p{White_Space}\p{Control}\p{Format}\p{Default_Ignorable_Code_Point}]/u;

/** Whether a Unicode scalar is expected to paint ink rather than layout. */
export function isPaintableCodePoint(codePoint) {
  if (!Number.isInteger(codePoint) || codePoint < 0 || codePoint > 0x10ffff) return false;
  if (codePoint >= 0xd800 && codePoint <= 0xdfff) return false;
  return !NON_PAINTING.test(String.fromCodePoint(codePoint));
}

/** Apply the small set of CSS text transforms that can change a painted code point. */
export function applyTextTransform(text, transform) {
  const value = String(text ?? '');
  switch (String(transform ?? '').toLowerCase()) {
    case 'uppercase':
      return value.toUpperCase();
    case 'lowercase':
      return value.toLowerCase();
    case 'capitalize':
      return value.replace(/(^|[\s\p{P}\p{S}])(\p{L})/gu, (_, lead, letter) => lead + letter.toUpperCase());
    case 'full-width':
      return [...value]
        .map((character) => {
          const codePoint = character.codePointAt(0);
          if (codePoint === 0x20) return '\u3000';
          if (codePoint >= 0x21 && codePoint <= 0x7e) return String.fromCodePoint(codePoint + 0xfee0);
          return character;
        })
        .join('');
    default:
      return value;
  }
}

function normalizedWeight(weight) {
  const value = String(weight ?? '').trim().toLowerCase();
  if (value === '' || value === 'normal') return '400';
  if (value === 'bold') return '700';
  return value;
}

function normalizedStyle(style) {
  const value = String(style ?? '').trim().toLowerCase();
  return value === '' ? 'normal' : value;
}

function compareRecords(left, right) {
  return (
    left.codePoint - right.codePoint ||
    Number.parseInt(left.weight, 10) - Number.parseInt(right.weight, 10) ||
    left.style.localeCompare(right.style)
  );
}

/**
 * Turn raw painted text sources into distinct code points with their font
 * variant. Text transforms are applied here, before filtering, because CSS can
 * paint a code point that is not present in the DOM string.
 */
export function glyphRecordsFromSources(sources) {
  const records = new Map();
  for (const source of sources ?? []) {
    const text = applyTextTransform(source?.text, source?.transform);
    const weight = normalizedWeight(source?.weight);
    const style = normalizedStyle(source?.style);
    for (const character of text) {
      const codePoint = character.codePointAt(0);
      if (!isPaintableCodePoint(codePoint)) continue;
      const key = `${codePoint}\u0000${weight}\u0000${style}`;
      if (!records.has(key)) {
        records.set(key, { character, codePoint, weight, style });
      }
    }
  }
  return [...records.values()].sort(compareRecords);
}

/**
 * Scan the current document for text that can contribute pixels to the shot.
 *
 * Kept self-contained because Puppeteer serializes it for `page.evaluate`.
 * Returns raw text plus the computed transform/weight/style; the pure helper
 * above applies the transform and filters code points. This deliberately does
 * not mutate the DOM: the broader diagnostic platform-font probe keeps its own
 * marker scan so the approved font-union fingerprint does not drift.
 */
export function collectVisibleGlyphSources() {
  const doc = globalThis.document;
  if (!doc?.body) return [];
  const view = doc.defaultView;
  const viewportWidth = Number.isFinite(view?.innerWidth) ? view.innerWidth : 0;
  const viewportHeight = Number.isFinite(view?.innerHeight) ? view.innerHeight : 0;
  const sources = [];

  function styleFor(element) {
    return view?.getComputedStyle ? view.getComputedStyle(element) : null;
  }

  function displayed(element, style = styleFor(element)) {
    if (!element || !style) return false;
    if (style.display === 'none') return false;
    if (style.visibility === 'hidden' || style.visibility === 'collapse') return false;
    if (style.opacity === '0') return false;
    if (typeof element.checkVisibility === 'function') {
      try {
        if (
          !element.checkVisibility({
            checkOpacity: true,
            checkVisibilityCSS: true,
            contentVisibilityAuto: true,
          })
        ) {
          return false;
        }
      } catch {
        // Older engines do not accept every option; the style checks above still apply.
      }
    }
    return true;
  }

  function rectPainted(rect, element) {
    if (!rect || rect.width <= 1e-6 || rect.height <= 1e-6) return false;
    if (
      viewportWidth > 0 &&
      (rect.right <= 1e-6 ||
        rect.bottom <= 1e-6 ||
        rect.left >= viewportWidth - 1e-6 ||
        rect.top >= viewportHeight - 1e-6)
    ) {
      return false;
    }
    let ancestor = element;
    while (ancestor && ancestor !== doc.documentElement) {
      const style = styleFor(ancestor);
      if (!style) break;
      const clipsX = style.overflowX !== 'visible';
      const clipsY = style.overflowY !== 'visible';
      if (clipsX || clipsY) {
        const box = ancestor.getBoundingClientRect();
        if (clipsX && (rect.right <= box.left + 1e-6 || rect.left >= box.right - 1e-6)) return false;
        if (clipsY && (rect.bottom <= box.top + 1e-6 || rect.top >= box.bottom - 1e-6)) return false;
      }
      ancestor = ancestor.parentElement;
    }
    return true;
  }

  function elementPainted(element, style = styleFor(element)) {
    if (!displayed(element, style)) return false;
    const rects = element.getClientRects();
    if (!rects || rects.length === 0) return false;
    for (const rect of rects) {
      if (rectPainted(rect, element)) return true;
    }
    return false;
  }

  function textNodePainted(node, parent, style) {
    if (!displayed(parent, style)) return false;
    if (typeof doc.createRange === 'function') {
      const range = doc.createRange();
      range.selectNodeContents(node);
      const rects = range.getClientRects();
      for (const rect of rects) {
        if (rectPainted(rect, parent)) return true;
      }
      return false;
    }
    const rects = parent.getClientRects();
    for (const rect of rects) {
      if (rectPainted(rect, parent)) return true;
    }
    return false;
  }

  function add(text, style) {
    const value = String(text ?? '');
    if (value.trim() === '') return;
    sources.push({
      text: value,
      transform: style?.textTransform ?? 'none',
      weight: style?.fontWeight ?? '400',
      style: style?.fontStyle ?? 'normal',
    });
  }

  const walker = doc.createTreeWalker(doc.body, NodeFilter.SHOW_TEXT);
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    const text = node.nodeValue ?? '';
    if (text.trim() === '') continue;
    const parent = node.parentElement;
    if (!parent) continue;
    if (parent.closest('script, style, noscript, template, option, textarea, title, desc')) continue;
    const style = styleFor(parent);
    if (!textNodePainted(node, parent, style)) continue;
    add(text, style);
  }

  const textInputTypes = new Set([
    'text',
    'search',
    'email',
    'url',
    'tel',
    'number',
    'date',
    'time',
    'datetime-local',
    'month',
    'week',
  ]);
  const buttonTypes = new Set(['button', 'submit', 'reset']);

  function addValueOrPlaceholder(control, style) {
    const value = typeof control.value === 'string' ? control.value : '';
    if (value !== '') {
      add(value, style);
      return;
    }
    add(control.getAttribute('placeholder') ?? '', style);
  }

  for (const control of doc.body.querySelectorAll('input, textarea, select')) {
    const style = styleFor(control);
    if (!elementPainted(control, style)) continue;
    const tag = control.tagName.toLowerCase();
    if (tag === 'textarea') {
      addValueOrPlaceholder(control, style);
      continue;
    }
    if (tag === 'select') {
      const selected = control.selectedOptions
        ? [...control.selectedOptions]
        : [...(control.options ?? [])].filter((option) => option.selected);
      const visible = control.multiple ? selected : selected.slice(0, 1);
      for (const option of visible) {
        add(option.label ?? option.textContent ?? '', style);
      }
      continue;
    }
    const type = (control.getAttribute('type') ?? 'text').toLowerCase();
    if (buttonTypes.has(type)) {
      add(control.value ?? '', style);
    } else if (type === 'password') {
      const value = typeof control.value === 'string' ? control.value : '';
      if (value === '') add(control.getAttribute('placeholder') ?? '', style);
    } else if (textInputTypes.has(type)) {
      addValueOrPlaceholder(control, style);
    }
  }

  return sources;
}

/**
 * Render each record with the bundled-only stack and an absent-family stack,
 * returning the records whose rasters are identical and inked.
 *
 * Kept self-contained because Puppeteer serializes it for `page.evaluate`.
 * `createCanvas` and `document` are injectable for the unit test; the browser
 * call relies on the defaults.
 */
export function findUncoveredGlyphs(records, options = {}) {
  const families = options.families;
  if (!Array.isArray(families) || families.length === 0) {
    throw new Error('capture glyph probe needs at least one bundled font family');
  }
  const fontSize = Number.isFinite(options.fontSize) ? options.fontSize : 48;
  const canvasSize = Number.isFinite(options.canvasSize) ? options.canvasSize : 128;
  const absentFamily =
    typeof options.absentFamily === 'string' && options.absentFamily !== ''
      ? options.absentFamily
      : 'aps-capture-absent-glyph-family';
  const quoteFamily = (family) => `"${String(family).replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
  const bundledStack = families.map(quoteFamily).join(', ');
  const absentStack = quoteFamily(absentFamily);
  const drawX = Math.max(0, Math.round(fontSize / 2));
  const drawY = Math.max(0, Math.round(canvasSize - fontSize / 2));

  function makeCanvas(width, height) {
    if (typeof options.createCanvas === 'function') {
      const canvas = options.createCanvas(width, height);
      if (!canvas) throw new Error('capture glyph probe canvas factory returned no canvas');
      if (canvas.width !== width) canvas.width = width;
      if (canvas.height !== height) canvas.height = height;
      return canvas;
    }
    const doc = options.doc ?? globalThis.document;
    if (typeof doc?.createElement !== 'function') {
      throw new Error('capture glyph probe has no document canvas');
    }
    const canvas = doc.createElement('canvas');
    canvas.width = width;
    canvas.height = height;
    return canvas;
  }

  function renderPixels(font, character) {
    const canvas = makeCanvas(canvasSize, canvasSize);
    const context = canvas.getContext?.('2d');
    if (
      !context ||
      typeof context.fillText !== 'function' ||
      typeof context.getImageData !== 'function'
    ) {
      throw new Error('capture glyph probe could not acquire a 2D canvas context');
    }
    if (typeof context.clearRect === 'function') context.clearRect(0, 0, canvasSize, canvasSize);
    context.font = font;
    context.textBaseline = 'alphabetic';
    context.fillStyle = '#000';
    context.fillText(character, drawX, drawY);
    const image = context.getImageData(0, 0, canvasSize, canvasSize);
    if (
      !image ||
      !image.data ||
      image.width !== canvasSize ||
      image.height !== canvasSize ||
      image.data.length !== canvasSize * canvasSize * 4
    ) {
      throw new Error('capture glyph probe received incomplete canvas pixels');
    }
    return image.data;
  }

  const unique = new Map();
  for (const record of records ?? []) {
    const codePoint = Number.isInteger(record?.codePoint)
      ? record.codePoint
      : record?.character?.codePointAt?.(0);
    if (!Number.isInteger(codePoint)) continue;
    const character = record.character ?? String.fromCodePoint(codePoint);
    const weight = String(record.weight ?? '400');
    const style = String(record.style ?? 'normal');
    const key = `${codePoint}\u0000${weight}\u0000${style}`;
    if (!unique.has(key)) unique.set(key, { character, codePoint, weight, style });
  }

  const uncovered = [];
  for (const record of unique.values()) {
    const bundledPixels = renderPixels(
      `${record.style} ${record.weight} ${fontSize}px ${bundledStack}`,
      record.character,
    );
    const absentPixels = renderPixels(
      `${record.style} ${record.weight} ${fontSize}px ${absentStack}`,
      record.character,
    );
    let inked = false;
    let identical = true;
    for (let index = 0; index < bundledPixels.length; index += 4) {
      if (bundledPixels[index + 3] !== 0 || absentPixels[index + 3] !== 0) inked = true;
      if (identical && bundledPixels[index] !== absentPixels[index]) identical = false;
      if (identical && bundledPixels[index + 1] !== absentPixels[index + 1]) identical = false;
      if (identical && bundledPixels[index + 2] !== absentPixels[index + 2]) identical = false;
      if (identical && bundledPixels[index + 3] !== absentPixels[index + 3]) identical = false;
    }
    if (inked && identical) uncovered.push(record);
  }

  uncovered.sort(
    (left, right) =>
      left.codePoint - right.codePoint ||
      Number.parseInt(left.weight, 10) - Number.parseInt(right.weight, 10) ||
      left.style.localeCompare(right.style),
  );
  return uncovered;
}

function formatCodePoint(codePoint) {
  return `U+${codePoint.toString(16).toUpperCase().padStart(4, '0')}`;
}

/** Render the refusal for every uncovered code point on one captured route. */
export function formatGlyphRefusal({ route, url, uncovered }) {
  if (!uncovered || uncovered.length === 0) return '';
  const count = uncovered.length;
  const lines = [
    `screenshots: ${route ?? 'unknown route'}${url ? ` (${url})` : ''} paints ${count} character${
      count === 1 ? '' : 's'
    } with no bundled glyph`,
  ];
  for (const record of uncovered) {
    lines.push(
      `  ${formatCodePoint(record.codePoint)} ${JSON.stringify(record.character)} ` +
        `[weight ${record.weight}, style ${record.style}]`,
    );
  }
  lines.push(
    '  Extend one of the committed symbol subsets and regenerate scripts/e2e/font-coverage.json,',
    '  or remove the character from the runtime fixture data, then rerun the capture.',
  );
  return lines.join('\n');
}
