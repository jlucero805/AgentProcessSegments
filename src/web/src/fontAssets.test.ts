import { readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { MERMAID_FONT_FAMILY } from './mermaid';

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
const mermaidDiagramSource = readFileSync(path.join(webRoot, 'src', 'MermaidDiagram.tsx'), 'utf8');

const INTER_ROMAN_URL = '/fonts/InterVariable.woff2';
const INTER_ITALIC_URL = '/fonts/InterVariable-Italic.woff2';
const MONO_REGULAR_URL = '/fonts/JetBrainsMono-Regular.woff2';
const MONO_BOLD_URL = '/fonts/JetBrainsMono-Bold.woff2';
const SYMBOLS_URL = '/fonts/NotoSansSymbols2-Subset.woff2';
const MATH_URL = '/fonts/NotoSansMath-Subset.woff2';

/** The `@font-face` blocks in styles.css, in source order. */
function fontFaces() {
  return stylesCss.match(/@font-face\s*\{[^}]*\}/g) ?? [];
}

function facesFor(family: string) {
  return fontFaces().filter((block) => block.includes(`font-family: '${family}';`));
}

function faceWith(family: string, style: string, weight: string) {
  return facesFor(family).find(
    (block) =>
      new RegExp(`font-style:\\s*${style}\\s*;`).test(block) &&
      new RegExp(`font-weight:\\s*${weight}\\s*;`).test(block),
  );
}

const WOFF2_FILES: ReadonlyArray<readonly [string, number]> = [
  ['InterVariable.woff2', 100_000],
  ['InterVariable-Italic.woff2', 100_000],
  ['JetBrainsMono-Regular.woff2', 80_000],
  ['JetBrainsMono-Bold.woff2', 80_000],
  ['NotoSansSymbols2-Subset.woff2', 2_000],
  ['NotoSansMath-Subset.woff2', 2_000],
];

describe('bundled UI fonts', () => {
  it('ships every face as woff2 with both OFL licenses beside them', () => {
    for (const [file, minimum] of WOFF2_FILES) {
      const buffer = readFileSync(path.join(fontsDir, file));
      expect(buffer.subarray(0, 4).toString('latin1')).toBe('wOF2');
      expect(buffer.byteLength).toBeGreaterThan(minimum);
    }

    const interLicensePath = path.join(fontsDir, 'OFL.txt');
    const interLicense = readFileSync(interLicensePath, 'utf8');
    expect(interLicense).toContain('SIL OPEN FONT LICENSE Version 1.1');
    expect(interLicense).toContain('Copyright (c) 2016 The Inter Project Authors');
    expect(statSync(interLicensePath).size).toBeGreaterThan(1_000);

    const monoLicensePath = path.join(fontsDir, 'OFL-JetBrainsMono.txt');
    const monoLicense = readFileSync(monoLicensePath, 'utf8');
    expect(monoLicense).toContain('SIL OPEN FONT LICENSE Version 1.1');
    expect(monoLicense).toContain('Copyright 2020 The JetBrains Mono Project Authors');
    expect(statSync(monoLicensePath).size).toBeGreaterThan(1_000);

    for (const [file, copyright] of [
      ['OFL-NotoSansSymbols2.txt', 'Copyright 2022 The Noto Project Authors'],
      ['OFL-NotoSansMath.txt', 'Copyright 2022 The Noto Project Authors'],
    ] as const) {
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

  it('declares the two bundled symbol faces for glyphs the primary faces lack', () => {
    const symbols = faceWith('Noto Sans Symbols 2', 'normal', '400');
    const math = faceWith('Noto Sans Math', 'normal', '400');
    expect(symbols).toBeDefined();
    expect(math).toBeDefined();
    expect(symbols).toContain(`url('${SYMBOLS_URL}') format('woff2')`);
    expect(math).toContain(`url('${MATH_URL}') format('woff2')`);
    expect(facesFor('Noto Sans Symbols 2')).toHaveLength(1);
    expect(facesFor('Noto Sans Math')).toHaveLength(1);

    for (const block of [symbols, math]) {
      expect(block).toContain('font-display: block;');
    }
  });

  it('never lets a local or remote source win over a committed asset', () => {
    for (const block of fontFaces()) {
      expect(block).not.toMatch(/local\(/);
      expect(block).not.toMatch(/https?:\/\//);
      expect(block).not.toMatch(/url\(\s*['"]?\/\//);
    }
  });

  it('keeps the sans stack and puts the bundled faces first', () => {
    expect(stylesCss).toMatch(
      /:root\s*\{\s*font-family:\s*Inter,\s*'Noto Sans Symbols 2',\s*'Noto Sans Math',\s*system-ui,\s*-apple-system,\s*sans-serif;/,
    );
    expect(tailwindConfig).toMatch(
      /sans:\s*\[\s*'Inter',\s*'"Noto Sans Symbols 2"',\s*'"Noto Sans Math"',\s*'system-ui',\s*'-apple-system',\s*'sans-serif',?\s*\]/,
    );
    expect(tailwindConfig).toMatch(
      /mono:\s*\[\s*'JetBrains Mono',\s*'"Noto Sans Symbols 2"',\s*'"Noto Sans Math"',\s*'ui-monospace',\s*'SFMono-Regular',\s*'Menlo',\s*'Consolas',\s*'monospace',?\s*\]/,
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
  });

  it('overrides Mermaid SVG presentation attributes that name a host font', () => {
    // Sequence-number labels carry `font-family="sans-serif"`, which the
    // capture would otherwise rasterize from the host's DejaVu Sans.
    expect(mermaidDiagramSource).toContain('mermaid-diagram');
    expect(stylesCss).toMatch(
      /\.mermaid-diagram svg text,\s*\.mermaid-diagram svg tspan\s*\{[^}]*font-family:\s*Inter,\s*'Noto Sans Symbols 2',\s*'Noto Sans Math',\s*system-ui/,
    );
  });
});
