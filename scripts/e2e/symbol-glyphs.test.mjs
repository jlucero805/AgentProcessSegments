import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { PINNED_GLYPHS, nonAsciiGlyphs } from './symbol-glyphs.mjs';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

function sortedGlyphs(glyphs) {
  return [...glyphs].sort((left, right) => left.codePointAt(0) - right.codePointAt(0));
}

function hex(glyphs) {
  return glyphs.map((glyph) => `U+${glyph.codePointAt(0).toString(16).toUpperCase()}`).join(', ');
}

/** Production SPA modules, excluding tests because they never paint. */
function uiSources() {
  const sourceRoot = path.join(repoRoot, 'src', 'web', 'src');
  return readdirSync(sourceRoot, { recursive: true })
    .filter(
      (entry) =>
        typeof entry === 'string' &&
        /\.(ts|tsx)$/.test(entry) &&
        !/\.test\.(ts|tsx)$/.test(entry),
    )
    .map((entry) => path.join(sourceRoot, entry));
}

/**
 * The Markdown Help actually serves: the manifest's `source` entries. Internal
 * working notes are intentionally absent, so they never constrain the glyph set.
 */
function helpSources() {
  const manifest = readFileSync(
    path.join(repoRoot, 'src', 'server', 'src', 'docs', 'manifest.ts'),
    'utf8',
  );
  const sources = [...manifest.matchAll(/\bsource:\s*'([^']+)'/g)].map((match) => match[1]);
  assert.ok(sources.length >= 10, 'the Help manifest should name every served page');
  return sources.map((source) => path.join(repoRoot, source));
}

function readAll(files) {
  return files.map((file) => readFileSync(file, 'utf8')).join('\n');
}

test('the pinned glyph list is unique and sorted by code point', () => {
  assert.deepEqual(PINNED_GLYPHS, sortedGlyphs(PINNED_GLYPHS));
  assert.equal(new Set(PINNED_GLYPHS).size, PINNED_GLYPHS.length);
});

test('the SPA and served Help paint only pinned glyphs', () => {
  const painted = sortedGlyphs(nonAsciiGlyphs(readAll([...uiSources(), ...helpSources()])));
  assert.deepEqual(
    painted,
    [...PINNED_GLYPHS],
    `the product paints unpinned glyphs (${hex(
      painted.filter((glyph) => !PINNED_GLYPHS.includes(glyph)),
    )}) or the pinned list has stale entries (${hex(
      PINNED_GLYPHS.filter((glyph) => !painted.includes(glyph)),
    )}); update symbol-glyphs.mjs and prove coverage in font-coverage.test.mjs`,
  );
});

test('nonAsciiGlyphs keeps the Unicode order and drops ASCII and duplicates', () => {
  assert.deepEqual(nonAsciiGlyphs(''), []);
  assert.deepEqual(nonAsciiGlyphs('abc 123'), []);
  assert.deepEqual(nonAsciiGlyphs('→ · →'), ['·', '→']);
  assert.deepEqual(nonAsciiGlyphs('⤢☰'), ['☰', '⤢']);
});
