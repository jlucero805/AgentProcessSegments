import assert from 'node:assert/strict';
import test from 'node:test';
import {
  ABSENT_GLYPH_FAMILY,
  CAPTURE_GLYPH_CANVAS_SIZE,
  CAPTURE_GLYPH_FONT_SIZE,
  applyTextTransform,
  findUncoveredGlyphs,
  formatGlyphRefusal,
  glyphRecordsFromSources,
  isPaintableCodePoint,
} from './capture-glyphs.mjs';
import { CAPTURE_FONT_FACES } from './screenshot-fonts.mjs';

const FAMILIES = CAPTURE_FONT_FACES.map((family) => family.family);

function pixelsWithByte(byte) {
  const data = new Uint8ClampedArray(CAPTURE_GLYPH_CANVAS_SIZE * CAPTURE_GLYPH_CANVAS_SIZE * 4);
  data[0] = byte;
  data[3] = byte === 0 ? 0 : 255;
  return data;
}

function renderedGlyphs(pixelFor, { contextFailure = null, imageFailure = null } = {}) {
  const calls = [];
  const createCanvas = (width, height) => {
    const state = { font: '', pixels: pixelsWithByte(0) };
    const context = {
      get font() {
        return state.font;
      },
      set font(value) {
        state.font = value;
      },
      clearRect() {},
      fillText(character, x, y) {
        calls.push({ font: state.font, character, x, y, width, height });
        state.pixels = pixelFor({ font: state.font, character, width, height });
      },
      getImageData() {
        if (imageFailure) return imageFailure;
        return { width, height, data: state.pixels };
      },
    };
    const canvas = {
      width,
      height,
      getContext(kind) {
        if (contextFailure) return contextFailure;
        return kind === '2d' ? context : null;
      },
    };
    return canvas;
  };
  return { calls, createCanvas };
}

test('the raster probe uses only the exact bundled CSS families, then an absent family', () => {
  const rendered = renderedGlyphs(({ font }) =>
    pixelsWithByte(font.includes(`"${ABSENT_GLYPH_FAMILY}"`) ? 240 : 180),
  );

  const uncovered = findUncoveredGlyphs(
    [{ character: 'A', codePoint: 0x41, weight: '700', style: 'italic' }],
    { families: FAMILIES, createCanvas: rendered.createCanvas },
  );

  assert.deepEqual(uncovered, []);
  assert.deepEqual(
    rendered.calls.map((call) => call.font),
    [
      `italic 700 ${CAPTURE_GLYPH_FONT_SIZE}px "Inter", "JetBrains Mono", "Noto Sans Symbols 2", "Noto Sans Math"`,
      `italic 700 ${CAPTURE_GLYPH_FONT_SIZE}px "${ABSENT_GLYPH_FAMILY}"`,
    ],
  );
  for (const call of rendered.calls) {
    assert.doesNotMatch(call.font, /system-ui|sans-serif|monospace|serif/);
    assert.equal(call.x, 24);
    assert.equal(call.y, 104);
  }
});

test('different pixels prove a bundled glyph and identical inked pixels refuse it', () => {
  const rendered = renderedGlyphs(({ font, character }) => {
    const absent = font.includes(`"${ABSENT_GLYPH_FAMILY}"`);
    if (character === '♠') return pixelsWithByte(240);
    return pixelsWithByte(absent ? 240 : 180);
  });

  const uncovered = findUncoveredGlyphs(
    [
      { character: 'A', codePoint: 0x41, weight: '400', style: 'normal' },
      { character: '♠', codePoint: 0x2660, weight: '400', style: 'normal' },
    ],
    { families: FAMILIES, createCanvas: rendered.createCanvas },
  );

  assert.deepEqual(
    uncovered.map((record) => record.character),
    ['♠'],
  );
});

test('characters that paint no ink in either raster are not refusals', () => {
  const rendered = renderedGlyphs(() => pixelsWithByte(0));

  const uncovered = findUncoveredGlyphs(
    [{ character: '\u2800', codePoint: 0x2800, weight: '400', style: 'normal' }],
    { families: FAMILIES, createCanvas: rendered.createCanvas },
  );

  assert.deepEqual(uncovered, []);
});

test('uncovered records are deduplicated, sorted by code point, and keep astral code points whole', () => {
  const rendered = renderedGlyphs(() => pixelsWithByte(240));

  const uncovered = findUncoveredGlyphs(
    [
      { character: '😀', codePoint: 0x1f600, weight: '400', style: 'normal' },
      { character: '♠', codePoint: 0x2660, weight: '700', style: 'normal' },
      { character: '♠', codePoint: 0x2660, weight: '700', style: 'normal' },
      { character: 'A', codePoint: 0x41, weight: '400', style: 'italic' },
      { character: '♠', codePoint: 0x2660, weight: '400', style: 'normal' },
    ],
    { families: FAMILIES, createCanvas: rendered.createCanvas },
  );

  assert.deepEqual(
    uncovered.map((record) => [record.codePoint, record.weight, record.style]),
    [
      [0x41, '400', 'italic'],
      [0x2660, '400', 'normal'],
      [0x2660, '700', 'normal'],
      [0x1f600, '400', 'normal'],
    ],
  );
  assert.equal(rendered.calls.length, 8, 'duplicate records must not be rasterized twice');
});

test('glyph records apply CSS transforms, preserve variants, and skip non-painting characters', () => {
  const records = glyphRecordsFromSources([
    {
      text: 'aA \n\u200b\u0301\u2028',
      transform: 'uppercase',
      weight: '700',
      style: 'italic',
    },
    { text: '\u200b\u00a0\u0000', transform: 'none', weight: '400', style: 'normal' },
  ]);

  assert.deepEqual(
    records.map((record) => [record.codePoint, record.weight, record.style]),
    [
      [0x41, '700', 'italic'],
      [0x301, '700', 'italic'],
    ],
  );
  assert.equal(isPaintableCodePoint(0x20), false);
  assert.equal(isPaintableCodePoint(0x200b), false);
  assert.equal(isPaintableCodePoint(0xd83d), false);
  assert.equal(isPaintableCodePoint(0x301), true);
  assert.equal(isPaintableCodePoint(0x1f600), true);
  assert.equal(applyTextTransform('ß', 'uppercase'), 'SS');
  assert.equal(applyTextTransform('AZ', 'full-width'), 'ＡＺ');
});

test('the refusal names the route, URL, escaped character, code point, and extension workflow', () => {
  const message = formatGlyphRefusal({
    route: 'master',
    url: 'http://127.0.0.1:4321/master',
    uncovered: [
      { character: '♠', codePoint: 0x2660, weight: '700', style: 'normal' },
      { character: '😀', codePoint: 0x1f600, weight: '400', style: 'normal' },
    ],
  });

  assert.match(message, /master/);
  assert.match(message, /http:\/\/127\.0\.0\.1:4321\/master/);
  assert.match(message, /U\+2660 "♠"/);
  assert.match(message, /U\+1F600 "😀"/);
  assert.match(message, /weight 700, style normal/);
  assert.match(message, /symbol subsets/);
  assert.match(message, /font-coverage\.json/);
  assert.equal(formatGlyphRefusal({ route: 'master', url: '', uncovered: [] }), '');
});

test('the glyph probe fails closed without canvas families, pixels, or a 2D context', () => {
  const record = [{ character: 'A', codePoint: 0x41, weight: '400', style: 'normal' }];

  assert.throws(
    () => findUncoveredGlyphs(record, { families: [], createCanvas: renderedGlyphs(() => pixelsWithByte(1)).createCanvas }),
    /at least one bundled font family/,
  );
  assert.throws(
    () =>
      findUncoveredGlyphs(record, {
        families: FAMILIES,
        createCanvas: () => ({ width: 128, height: 128, getContext: () => null }),
      }),
    /2D canvas context/,
  );
  assert.throws(
    () =>
      findUncoveredGlyphs(record, {
        families: FAMILIES,
        createCanvas: renderedGlyphs(() => pixelsWithByte(1), {
          imageFailure: { width: 1, height: 1, data: new Uint8ClampedArray(4) },
        }).createCanvas,
      }),
    /incomplete canvas pixels/,
  );
  assert.throws(
    () => findUncoveredGlyphs(record, { families: FAMILIES, createCanvas: () => null }),
    /returned no canvas/,
  );
});
