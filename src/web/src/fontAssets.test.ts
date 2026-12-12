import { readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { MERMAID_FONT_FAMILY } from './mermaid';

// The committed screenshots render text with the font this app ships, so these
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

const ROMAN_URL = '/fonts/InterVariable.woff2';
const ITALIC_URL = '/fonts/InterVariable-Italic.woff2';

/** The `@font-face` blocks in styles.css, in source order. */
function fontFaces() {
  return stylesCss.match(/@font-face\s*\{[^}]*\}/g) ?? [];
}

function faceFor(style: string) {
  return fontFaces().find((block) => new RegExp(`font-style:\\s*${style}\\s*;`).test(block));
}

const WOFF2_FILES: ReadonlyArray<readonly [string, number]> = [
  ['InterVariable.woff2', 100_000],
  ['InterVariable-Italic.woff2', 100_000],
];

describe('bundled UI font', () => {
  it('ships both faces as woff2 with the OFL license next to them', () => {
    for (const [file, minimum] of WOFF2_FILES) {
      const buffer = readFileSync(path.join(fontsDir, file));
      expect(buffer.subarray(0, 4).toString('latin1')).toBe('wOF2');
      expect(buffer.byteLength).toBeGreaterThan(minimum);
    }

    const licensePath = path.join(fontsDir, 'OFL.txt');
    const license = readFileSync(licensePath, 'utf8');
    expect(license).toContain('SIL OPEN FONT LICENSE Version 1.1');
    expect(license).toContain('Copyright (c) 2016 The Inter Project Authors');
    expect(statSync(licensePath).size).toBeGreaterThan(1_000);
  });

  it('declares both faces from the app origin with a blocking display policy', () => {
    const roman = faceFor('normal');
    const italic = faceFor('italic');
    expect(roman).toBeDefined();
    expect(italic).toBeDefined();

    expect(roman).toContain("font-family: 'Inter';");
    expect(roman).toContain('font-weight: 100 900;');
    expect(roman).toContain(`url('${ROMAN_URL}') format('woff2')`);
    expect(italic).toContain(`url('${ITALIC_URL}') format('woff2')`);

    for (const block of [roman, italic]) {
      expect(block).toContain('font-display: block;');
    }
    for (const block of fontFaces()) {
      // A local() source would let a host-installed Inter win, and a remote one
      // would put a third party on the critical path of every screenshot.
      expect(block).not.toMatch(/local\(/);
      expect(block).not.toMatch(/https?:\/\//);
      expect(block).not.toMatch(/url\(\s*['"]?\/\//);
    }
  });

  it('keeps the public font stack and the Tailwind sans stack unchanged', () => {
    expect(stylesCss).toMatch(
      /:root\s*\{\s*font-family:\s*Inter,\s*system-ui,\s*-apple-system,\s*sans-serif;/,
    );
    expect(tailwindConfig).toMatch(
      /sans:\s*\['Inter',\s*'system-ui',\s*'-apple-system',\s*'sans-serif'\]/,
    );
  });

  it('preloads exactly the roman face that styles.css declares', () => {
    const preloads = [...indexHtml.matchAll(/<link\b[^>]*>/g)]
      .map((match) => match[0])
      .filter((tag) => tag.includes('rel="preload"'));
    expect(preloads).toHaveLength(1);

    const [preload] = preloads;
    expect(preload).toContain(`href="${ROMAN_URL}"`);
    expect(preload).toContain('as="font"');
    expect(preload).toContain('type="font/woff2"');
    // A font preload without crossorigin is fetched twice on a CORS-mode load.
    expect(preload).toMatch(/\scrossorigin[\s/>]/);
    expect(faceFor('normal')).toContain(ROMAN_URL);
  });

  it('renders Mermaid labels with the app stack', () => {
    expect(MERMAID_FONT_FAMILY).toBe("'Inter', system-ui, -apple-system, sans-serif");
    expect(stylesCss).toContain(MERMAID_FONT_FAMILY.replace(/'/g, ''));
  });
});
