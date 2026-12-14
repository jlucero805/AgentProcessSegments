import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { PINNED_GLYPHS } from './symbol-glyphs.mjs';

const coverageFile = path.join(path.dirname(fileURLToPath(import.meta.url)), 'font-coverage.json');

/** The only families the SPA bundles; the capture record may name fewer. */
const BUNDLED_FAMILIES = Object.freeze([
  'Inter Variable',
  'JetBrains Mono',
  'Noto Sans Symbols 2',
  'Noto Sans Math',
]);

function readCoverage() {
  return JSON.parse(readFileSync(coverageFile, 'utf8'));
}

function covers(ranges, codepoint) {
  return ranges.some(([start, end]) => codepoint >= start && codepoint <= end);
}

function coveredFamilies(families, codepoint) {
  return Object.entries(families)
    .filter(([, ranges]) => covers(ranges, codepoint))
    .map(([family]) => family);
}

test('the committed coverage dump lists every bundled family as valid ranges', () => {
  const coverage = readCoverage();
  assert.equal(coverage.schemaVersion, 1);
  assert.deepEqual(Object.keys(coverage.families).sort(), [...BUNDLED_FAMILIES].sort());

  for (const [family, ranges] of Object.entries(coverage.families)) {
    assert.ok(Array.isArray(ranges) && ranges.length > 0, `${family} needs at least one range`);
    let previousEnd = -1;
    for (const range of ranges) {
      assert.ok(Array.isArray(range) && range.length === 2, `${family} range must be [start, end]`);
      const [start, end] = range;
      assert.ok(Number.isInteger(start) && Number.isInteger(end), `${family} range bounds must be integers`);
      assert.ok(start > previousEnd, `${family} ranges must be sorted and non-overlapping`);
      assert.ok(end >= start, `${family} range must not be inverted`);
      previousEnd = end;
    }
  }
});

test('every pinned glyph is covered by a bundled face', () => {
  const { families } = readCoverage();
  const uncovered = PINNED_GLYPHS.filter((glyph) => coveredFamilies(families, glyph.codePointAt(0)).length === 0);
  assert.deepEqual(
    uncovered,
    [],
    `uncovered glyphs: ${uncovered
      .map((glyph) => `${glyph} U+${glyph.codePointAt(0).toString(16).toUpperCase()}`)
      .join(', ')}; extend a committed subset and regenerate font-coverage.json`,
  );
  for (const glyph of PINNED_GLYPHS) {
    assert.ok(
      coveredFamilies(families, glyph.codePointAt(0)).length > 0,
      `${glyph} must be painted by a bundled face`,
    );
  }
});
