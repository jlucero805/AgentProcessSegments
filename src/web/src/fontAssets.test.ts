import { readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { MONO_FONT_STACK } from './fonts';
import { MERMAID_FONT_FAMILY } from './mermaid';
import { terminalLines } from './terminal';

// The committed screenshots render text with the fonts this app ships, so these
// assets are part of the product, not a build detail. Without them the browser
// falls back to whatever the host installed and the same build paints different
// bytes on a different machine. This guard needs no build: it reads the source
// assets and the declarations that must agree with them.
const repoRoot = path.resolve(process.cwd(), '../..');
const webRoot = path.join(repoRoot, 'src', 'web');
const fontsDir = path.join(webRoot, 'public', 'fonts');
const stylesCss = readFileSync(path.join(webRoot, 'src', 'styles.css'), 'utf8');
const indexHtml = readFileSync(path.join(webRoot, 'index.html'), 'utf8');
const tailwindConfig = readFileSync(path.join(webRoot, 'tailwind.config.js'), 'utf8');

const INTER_ROMAN_URL = '/fonts/InterVariable.woff2';
const INTER_ITALIC_URL = '/fonts/InterVariable-Italic.woff2';
const MONO_REGULAR_URL = '/fonts/JetBrainsMono-Regular.woff2';
const MONO_BOLD_URL = '/fonts/JetBrainsMono-Bold.woff2';
const SYMBOLS_URL = '/fonts/NotoSansSymbols2-Regular.woff2';
const MATH_URL = '/fonts/NotoSansMath-Regular.woff2';

/** The `@font-face` blocks in styles.css, in source order. */
function fontFaces() {
  return stylesCss.match(/@font-face\s*\{[^}]*\}/g) ?? [];
}

function faceFamily(block: string): string {
  return /font-family:\s*'([^']+)';/.exec(block)?.[1] ?? '';
}

function facesFor(family: string) {
  return fontFaces().filter((block) => faceFamily(block) === family);
}

function faceWith(family: string, style: string, weight: string) {
  return facesFor(family).find(
    (block) =>
      new RegExp(`font-style:\\s*${style}\\s*;`).test(block) &&
      new RegExp(`font-weight:\\s*${weight}\\s*;`).test(block),
  );
}

type CodePointRange = readonly [start: number, end: number];

/** The `unicode-range` entries of one `@font-face` block. */
function unicodeRanges(block: string): CodePointRange[] {
  const value = /unicode-range:\s*([^;]+);/.exec(block)?.[1];
  if (!value) return [];
  return value.split(',').map((entry) => {
    const [start, end = start] = entry.trim().replace(/^U\+/i, '').split('-');
    return [Number.parseInt(start, 16), Number.parseInt(end, 16)] as const;
  });
}

function covers(block: string, codePoint: number): boolean {
  return unicodeRanges(block).some(([start, end]) => start <= codePoint && codePoint <= end);
}

function overlapsBasicLatin(block: string): boolean {
  return unicodeRanges(block).some(([start, end]) => start <= 0x7e && end >= 0x20);
}

function unquote(value: string): string {
  return value.trim().replace(/^['"]+|['"]+$/g, '');
}

/** The default font stack declared on :root in styles.css. */
function rootFontStack(): string[] {
  const value = /:root\s*\{[^}]*font-family:\s*([^;]+);/.exec(stylesCss)?.[1];
  return value ? value.split(',').map(unquote) : [];
}

/** A named font-family array from tailwind.config.js, unquoted. */
function tailwindFontStack(name: string): string[] {
  const value = new RegExp(`\\b${name}:\\s*\\[([^\\]]+)\\]`).exec(tailwindConfig)?.[1];
  return value ? value.split(',').map(unquote) : [];
}

const WOFF2_FILES: ReadonlyArray<readonly [string, number]> = [
  ['InterVariable.woff2', 100_000],
  ['InterVariable-Italic.woff2', 100_000],
  ['JetBrainsMono-Regular.woff2', 80_000],
  ['JetBrainsMono-Bold.woff2', 80_000],
  ['NotoSansSymbols2-Regular.woff2', 2_000],
  ['NotoSansMath-Regular.woff2', 2_000],
];

const OFL_LICENSES: ReadonlyArray<readonly [string, string]> = [
  ['OFL.txt', 'Copyright (c) 2016 The Inter Project Authors'],
  ['OFL-JetBrainsMono.txt', 'Copyright 2020 The JetBrains Mono Project Authors'],
  ['OFL-NotoSansSymbols2.txt', 'Copyright 2022 The Noto Project Authors'],
  ['OFL-NotoSansMath.txt', 'Copyright 2022 The Noto Project Authors'],
];

describe('bundled UI fonts', () => {
  it('ships every face as woff2 with its OFL license beside it', () => {
    for (const [file, minimum] of WOFF2_FILES) {
      const buffer = readFileSync(path.join(fontsDir, file));
      expect(buffer.subarray(0, 4).toString('latin1')).toBe('wOF2');
      expect(buffer.byteLength).toBeGreaterThan(minimum);
    }

    for (const [file, copyright] of OFL_LICENSES) {
      const licensePath = path.join(fontsDir, file);
      const license = readFileSync(licensePath, 'utf8');
      expect(license).toContain('SIL OPEN FONT LICENSE Version 1.1');
      expect(license).toContain(copyright);
      expect(statSync(licensePath).size).toBeGreaterThan(1_000);
    }
  });

  it('declares the Inter faces from the app origin with a blocking display policy', () => {
    const roman = faceWith('Inter', 'normal', '100 900');
    const italic = faceWith('Inter', 'italic', '100 900');
    expect(roman).toBeDefined();
    expect(italic).toBeDefined();
    expect(roman).toContain(`url('${INTER_ROMAN_URL}') format('woff2')`);
    expect(italic).toContain(`url('${INTER_ITALIC_URL}') format('woff2')`);

    for (const block of [roman, italic]) {
      expect(block).toContain('font-display: block;');
    }
  });

  it('declares the bundled mono faces first in the same app-origin policy', () => {
    const regular = faceWith('JetBrains Mono', 'normal', '400');
    const bold = faceWith('JetBrains Mono', 'normal', '700');
    expect(regular).toBeDefined();
    expect(bold).toBeDefined();
    expect(regular).toContain(`url('${MONO_REGULAR_URL}') format('woff2')`);
    expect(bold).toContain(`url('${MONO_BOLD_URL}') format('woff2')`);
    expect(facesFor('JetBrains Mono')).toHaveLength(2);

    for (const block of [regular, bold]) {
      expect(block).toContain('font-display: block;');
    }
  });

  it('declares the symbol subsets with exact ranges for captured glyphs', () => {
    const symbols = faceWith('Noto Sans Symbols 2', 'normal', '400');
    const math = faceWith('Noto Sans Math', 'normal', '400');
    expect(symbols).toBeDefined();
    expect(math).toBeDefined();
    expect(facesFor('Noto Sans Symbols 2')).toHaveLength(1);
    expect(facesFor('Noto Sans Math')).toHaveLength(1);
    expect(symbols).toContain(`url('${SYMBOLS_URL}') format('woff2')`);
    expect(math).toContain(`url('${MATH_URL}') format('woff2')`);

    for (const block of [symbols!, math!]) {
      expect(block).toContain('font-display: block;');
      expect(overlapsBasicLatin(block)).toBe(false);
    }

    // The committed faces are exact subsets, not the full upstream fonts: the
    // ranges must list only the glyphs the captured UI uses, so a later glyph
    // still falls back to the host and surfaces in the fingerprint.
    expect(unicodeRanges(symbols!)).toEqual([
      [0x23f8, 0x23f8],
      [0x2630, 0x2630],
      [0x270e, 0x270e],
    ]);
    expect(unicodeRanges(math!)).toEqual([
      [0x21b3, 0x21b3],
      [0x2921, 0x2922],
    ]);
    for (const codePoint of [0x2630, 0x270e, 0x23f8]) {
      expect(covers(symbols!, codePoint)).toBe(true);
    }
    for (const codePoint of [0x2921, 0x2922, 0x21b3]) {
      expect(covers(math!, codePoint)).toBe(true);
    }
    for (const file of ['NotoSansSymbols2-Regular.woff2', 'NotoSansMath-Regular.woff2']) {
      expect(readFileSync(path.join(fontsDir, file)).byteLength).toBeLessThan(20_000);
    }
  });

  it('covers the terminal pause marker before host fallbacks', () => {
    const paused = terminalLines([
      {
        id: 'paused',
        role: 'assistant',
        parts: [{ type: 'text', text: '⏸ paused by budget' }],
        createdAt: new Date(0),
      },
    ]).lines[0];
    expect(paused?.kind).toBe('paused');

    const marker = Array.from(paused!.text.trimStart())[0]!;
    const codePoint = marker.codePointAt(0)!;
    const bundledFamilies = new Set(fontFaces().map(faceFamily));
    const coveringFamilies = new Set(
      fontFaces()
        .filter((block) => covers(block, codePoint) && !overlapsBasicLatin(block))
        .map(faceFamily),
    );
    expect(coveringFamilies.size).toBeGreaterThan(0);

    // A marker only stays off a host fallback when every static input to the
    // browser's font fallback agrees: the rendered code point, an explicit
    // unicode-range on a committed face, and that family ahead of host
    // fallbacks in the stack the component inherits. jsdom has no shaping
    // engine, so this source guard is the unit-suite proof.
    const stacks: ReadonlyArray<readonly [string, string[]]> = [
      ['Tailwind mono', tailwindFontStack('mono')],
      [':root sans', rootFontStack()],
    ];
    for (const [name, stack] of stacks) {
      const hostIndex = stack.findIndex((family) => !bundledFamilies.has(family));
      const coveringIndex = stack.findIndex((family) => coveringFamilies.has(family));
      expect(hostIndex, `${name} has a host fallback`).toBeGreaterThan(-1);
      expect(coveringIndex, `${name} includes a bundled family covering ${marker}`).toBeGreaterThanOrEqual(0);
      expect(coveringIndex, `${name} puts the covering family before host fallbacks`).toBeLessThan(hostIndex);
    }
  });

  it('never lets a local or remote source win over a committed asset', () => {
    for (const block of fontFaces()) {
      expect(block).not.toMatch(/local\(/);
      expect(block).not.toMatch(/https?:\/\//);
      expect(block).not.toMatch(/url\(\s*['"]?\/\//);
    }
  });

  it('keeps the sans stack and puts the bundled mono face first', () => {
    expect(stylesCss).toMatch(
      /:root\s*\{\s*font-family:\s*Inter,\s*'Noto Sans Symbols 2',\s*'Noto Sans Math',\s*system-ui,\s*-apple-system,\s*sans-serif;/,
    );
    expect(tailwindConfig).toMatch(
      /sans:\s*\[\s*'Inter',\s*"'Noto Sans Symbols 2'",\s*"'Noto Sans Math'",\s*'system-ui',\s*'-apple-system',\s*'sans-serif',?\s*\]/,
    );
    expect(tailwindConfig).toMatch(
      /mono:\s*\[\s*'JetBrains Mono',\s*"'Noto Sans Symbols 2'",\s*"'Noto Sans Math'",\s*'ui-monospace',\s*'SFMono-Regular',\s*'Menlo',\s*'Consolas',\s*'monospace',?\s*\]/,
    );
    expect(MONO_FONT_STACK).toBe(
      "'JetBrains Mono', 'Noto Sans Symbols 2', 'Noto Sans Math', ui-monospace, SFMono-Regular, Menlo, Consolas, monospace",
    );
    expect(stylesCss).toMatch(
      /\.font-mono,\s*code,\s*pre,\s*kbd,\s*samp\s*\{\s*font-variant-ligatures:\s*none;\s*font-feature-settings:\s*'calt' 0,\s*'liga' 0;/,
    );
  });

  it('preloads exactly the committed regular faces that styles.css declares', () => {
    const preloads = [...indexHtml.matchAll(/<link\b[^>]*>/g)]
      .map((match) => match[0])
      .filter((tag) => tag.includes('rel="preload"'));
    expect(preloads).toHaveLength(2);

    const hrefs = preloads.map((tag) => /href="([^"]+)"/.exec(tag)?.[1]);
    expect(hrefs.sort()).toEqual([INTER_ROMAN_URL, MONO_REGULAR_URL].sort());
    for (const preload of preloads) {
      expect(preload).toContain('as="font"');
      expect(preload).toContain('type="font/woff2"');
      // A font preload without crossorigin is fetched twice on a CORS-mode load.
      expect(preload).toMatch(/\scrossorigin[\s/>]/);
    }
    expect(faceWith('Inter', 'normal', '100 900')).toContain(INTER_ROMAN_URL);
    expect(faceWith('JetBrains Mono', 'normal', '400')).toContain(MONO_REGULAR_URL);
  });

  it('renders Mermaid labels with the app stack', () => {
    expect(MERMAID_FONT_FAMILY).toBe(
      "'Inter', 'Noto Sans Symbols 2', 'Noto Sans Math', system-ui, -apple-system, sans-serif",
    );
    expect(stylesCss.replace(/'/g, '')).toContain(MERMAID_FONT_FAMILY.replace(/'/g, ''));
    expect(stylesCss).toMatch(
      /body\s*>\s*svg\s+text,\s*\[data-testid='help-article'\]\s+svg\s+text\s*\{[^}]*font-family:[^;]*Inter[^;]*Noto Sans Symbols 2[^;]*Noto Sans Math[^;]*sans-serif\s*!important;/,
    );
  });
});
