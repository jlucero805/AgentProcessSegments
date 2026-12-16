import { readFileSync } from 'node:fs';
import path from 'node:path';
import { brotliDecompressSync } from 'node:zlib';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';

// The mono stack renders terminal transcripts, agent logs, code blocks, and
// xterm without a host font. A non-ASCII literal outside JetBrains Mono or the
// bundled Noto symbol subsets would silently paint from whatever the host
// installed, so this guard scans the committed mono-rendered sources and
// fails on any code point the committed woff2 fonts do not cover. It needs no
// browser, build, or network: it reads the source files and the woff2 cmap
// tables under src/web/public/fonts/ directly.
//
// To add a newly mono-rendered source module, add its repo-relative path to
// MONO_SOURCES below. If the new glyph is intentional, use one the bundled
// fonts cover, or regenerate the symbol subset and update its unicode-range in
// styles.css, the ranges pinned in fontAssets.test.ts, and the docs.

const repoRoot = path.resolve(process.cwd(), '../..');
const fontsDir = path.join(repoRoot, 'src/web/public/fonts');
const stylesPath = path.join(repoRoot, 'src/web/src/styles.css');

// The sources whose string, template, and JSX text literals are painted with
// font-mono or passed to xterm. Keep this list explicit so a new mono surface
// raises a deliberate question rather than silently escaping the guard.
const MONO_SOURCES = [
  'src/web/src/terminal.ts',
  'src/web/src/agentLog.ts',
  'src/web/src/AgentLogTranscript.tsx',
  'src/web/src/TerminalTranscript.tsx',
  'src/web/src/Thread.tsx',
  'src/web/src/HelpPanel.tsx',
  'src/web/src/MermaidDiagram.tsx',
  'src/web/src/terminalOptions.ts',
] as const;

const MONO_FACES = [
  'JetBrainsMono-Regular.woff2',
  'JetBrainsMono-Bold.woff2',
] as const;

const SYMBOL_FACES = [
  ['Noto Sans Symbols 2', 'NotoSansSymbols2-Regular.woff2'],
  ['Noto Sans Math', 'NotoSansMath-Regular.woff2'],
] as const;

const INTER_FACE = 'InterVariable.woff2';

const KNOWN_TABLE_TAGS = [
  'cmap',
  'head',
  'hhea',
  'hmtx',
  'maxp',
  'name',
  'OS/2',
  'post',
  'cvt ',
  'fpgm',
  'glyf',
  'loca',
  'prep',
] as const;

interface GlyphOccurrence {
  file: string;
  line: number;
  codePoint: number;
  glyph: string;
}

type CodePointRange = readonly [start: number, end: number];

function readUIntBase128(buffer: Buffer, cursor: { offset: number }): number {
  let value = 0;
  for (let index = 0; index < 5; index += 1) {
    const byte = buffer[cursor.offset];
    cursor.offset += 1;
    if (byte === undefined) throw new Error('truncated WOFF2 UIntBase128');
    if (index === 0 && byte === 0x80) throw new Error('invalid WOFF2 UIntBase128');
    if (value & 0xfe000000) throw new Error('overflowing WOFF2 UIntBase128');
    value = (value << 7) | (byte & 0x7f);
    if ((byte & 0x80) === 0) return value;
  }
  throw new Error('unterminated WOFF2 UIntBase128');
}

function parseCmapFormat4(
  cmap: Buffer,
  offset: number,
  codePoints: Set<number>,
): void {
  const segCount = cmap.readUInt16BE(offset + 6) / 2;
  const endCodesOffset = offset + 14;
  const startCodesOffset = endCodesOffset + segCount * 2 + 2;
  const idDeltasOffset = startCodesOffset + segCount * 2;
  const idRangeOffsetsOffset = idDeltasOffset + segCount * 2;

  for (let index = 0; index < segCount; index += 1) {
    const endCode = cmap.readUInt16BE(endCodesOffset + index * 2);
    const startCode = cmap.readUInt16BE(startCodesOffset + index * 2);
    const idDelta = cmap.readInt16BE(idDeltasOffset + index * 2);
    const idRangeOffset = cmap.readUInt16BE(idRangeOffsetsOffset + index * 2);
    for (let codePoint = startCode; codePoint <= endCode; codePoint += 1) {
      if (codePoint === 0xffff) continue;
      let glyph: number;
      if (idRangeOffset === 0) {
        glyph = (codePoint + idDelta) & 0xffff;
      } else {
        const glyphAddress =
          idRangeOffsetsOffset + index * 2 + idRangeOffset + (codePoint - startCode) * 2;
        if (glyphAddress + 2 > cmap.length) continue;
        glyph = cmap.readUInt16BE(glyphAddress);
        if (glyph !== 0) glyph = (glyph + idDelta) & 0xffff;
      }
      if (glyph !== 0) codePoints.add(codePoint);
    }
  }
}

function parseCmapFormat12(
  cmap: Buffer,
  offset: number,
  codePoints: Set<number>,
): void {
  const groupCount = cmap.readUInt32BE(offset + 12);
  for (let index = 0; index < groupCount; index += 1) {
    const groupOffset = offset + 16 + index * 12;
    const start = cmap.readUInt32BE(groupOffset);
    const end = Math.min(cmap.readUInt32BE(groupOffset + 4), 0x10ffff);
    const startGlyph = cmap.readUInt32BE(groupOffset + 8);
    for (let codePoint = start; codePoint <= end; codePoint += 1) {
      if (startGlyph + (codePoint - start) !== 0) codePoints.add(codePoint);
    }
  }
}

function parseCmap(cmap: Buffer): Set<number> {
  const codePoints = new Set<number>();
  const tableCount = cmap.readUInt16BE(2);
  const offsets = new Set<number>();
  for (let index = 0; index < tableCount; index += 1) {
    offsets.add(cmap.readUInt32BE(4 + index * 8 + 4));
  }
  for (const offset of offsets) {
    const format = cmap.readUInt16BE(offset);
    if (format === 4) parseCmapFormat4(cmap, offset, codePoints);
    else if (format === 12) parseCmapFormat12(cmap, offset, codePoints);
  }
  return codePoints;
}

/** Read a WOFF2 font's cmap directly; Node's Brotli handles the table block. */
function woff2CmapCodePoints(buffer: Buffer): Set<number> {
  if (buffer.subarray(0, 4).toString('latin1') !== 'wOF2') {
    throw new Error('not a WOFF2 font');
  }
  const numTables = buffer.readUInt16BE(12);
  const totalCompressedSize = buffer.readUInt32BE(20);
  const cursor = { offset: 48 };
  const tables: Array<{ tag: string; length: number }> = [];

  for (let index = 0; index < numTables; index += 1) {
    const flags = buffer[cursor.offset];
    cursor.offset += 1;
    if (flags === undefined) throw new Error('truncated WOFF2 table directory');
    const tagIndex = flags & 0x3f;
    const transformVersion = (flags >> 6) & 0x03;
    let tag: string;
    if (tagIndex === 0x3f) {
      tag = buffer.subarray(cursor.offset, cursor.offset + 4).toString('latin1');
      cursor.offset += 4;
    } else {
      tag = KNOWN_TABLE_TAGS[tagIndex] ?? `table-${tagIndex}`;
    }
    let length = readUIntBase128(buffer, cursor);
    const transformed =
      tag === 'glyf' || tag === 'loca' ? transformVersion === 0 : transformVersion !== 0;
    if (transformed) length = readUIntBase128(buffer, cursor);
    tables.push({ tag, length });
  }

  const compressed = buffer.subarray(cursor.offset, cursor.offset + totalCompressedSize);
  const data = brotliDecompressSync(compressed);
  let dataOffset = 0;
  for (const table of tables) {
    if (table.tag === 'cmap') {
      return parseCmap(data.subarray(dataOffset, dataOffset + table.length));
    }
    dataOffset += table.length;
  }
  throw new Error('WOFF2 font has no cmap table');
}

function fontCmap(file: string): Set<number> {
  return woff2CmapCodePoints(readFileSync(path.join(fontsDir, file)));
}

function faceBlock(css: string, family: string): string {
  const blocks = css.match(/@font-face\s*\{[^}]*\}/g) ?? [];
  const block = blocks.find((entry) => entry.includes(`font-family: '${family}';`));
  if (block === undefined) throw new Error(`missing @font-face for ${family}`);
  return block;
}

function unicodeRanges(block: string): CodePointRange[] {
  const value = /unicode-range:\s*([^;]+);/.exec(block)?.[1];
  if (value === undefined) throw new Error('symbol face has no unicode-range');
  return value.split(',').map((entry) => {
    const [start, end = start] = entry.trim().replace(/^U\+/i, '').split('-');
    return [Number.parseInt(start, 16), Number.parseInt(end, 16)] as const;
  });
}

function inRanges(ranges: readonly CodePointRange[], codePoint: number): boolean {
  return ranges.some(([start, end]) => start <= codePoint && codePoint <= end);
}

interface Coverage {
  allowed: ReadonlySet<number>;
  symbolProblems: string[];
}

function codePointLabel(codePoint: number): string {
  return `U+${codePoint.toString(16).toUpperCase().padStart(4, '0')}`;
}

function loadCoverage(): Coverage {
  const allowed = new Set<number>();
  for (const file of MONO_FACES) {
    for (const codePoint of fontCmap(file)) allowed.add(codePoint);
  }

  const stylesCss = readFileSync(stylesPath, 'utf8');
  const symbolProblems: string[] = [];
  for (const [family, file] of SYMBOL_FACES) {
    const ranges = unicodeRanges(faceBlock(stylesCss, family));
    const cmap = fontCmap(file);
    for (const codePoint of cmap) {
      if (!inRanges(ranges, codePoint)) {
        symbolProblems.push(
          `${family} cmap has ${codePointLabel(codePoint)} outside its unicode-range`,
        );
      }
      if (inRanges(ranges, codePoint)) allowed.add(codePoint);
    }
    for (const [start, end] of ranges) {
      for (let codePoint = start; codePoint <= end; codePoint += 1) {
        if (!cmap.has(codePoint)) {
          symbolProblems.push(
            `${family} unicode-range lists ${codePointLabel(codePoint)} missing from its cmap`,
          );
        }
      }
    }
  }
  return { allowed, symbolProblems };
}

const COVERAGE = loadCoverage();

function literalTexts(file: string, source: string): Array<{ text: string; line: number }> {
  const sourceFile = ts.createSourceFile(
    file,
    source,
    ts.ScriptTarget.Latest,
    true,
    file.endsWith('.tsx') ? ts.ScriptKind.TSX : ts.ScriptKind.TS,
  );
  const literals: Array<{ text: string; line: number }> = [];
  const visit = (node: ts.Node): void => {
    if (
      ts.isStringLiteral(node) ||
      ts.isTemplateLiteralToken(node) ||
      ts.isJsxText(node)
    ) {
      const { line } = sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile));
      literals.push({ text: node.text, line: line + 1 });
    }
    ts.forEachChild(node, visit);
  };
  visit(sourceFile);
  return literals;
}

function scanSource(
  file: string,
  source: string,
  allowed: ReadonlySet<number> = COVERAGE.allowed,
): GlyphOccurrence[] {
  const violations: GlyphOccurrence[] = [];
  for (const literal of literalTexts(file, source)) {
    for (const glyph of literal.text) {
      const codePoint = glyph.codePointAt(0);
      if (codePoint === undefined || codePoint <= 0x7f) continue;
      if (!allowed.has(codePoint)) {
        violations.push({ file, line: literal.line, codePoint, glyph });
      }
    }
  }
  return violations;
}

function formatCoverageViolations(violations: readonly GlyphOccurrence[]): string {
  return violations
    .map(
      ({ file, line, codePoint, glyph }) =>
        `${file}:${line}: ${glyph} ${codePointLabel(codePoint)} is not covered by ` +
        'JetBrains Mono or the bundled symbol subsets. Fix: use a covered glyph, or extend ' +
        'the symbol subset and update its unicode-range in styles.css, the ranges in ' +
        'fontAssets.test.ts, and the docs.',
    )
    .join('\n');
}

describe('mono-rendered source glyphs', () => {
  it('keeps every committed mono source literal inside the bundled mono coverage', () => {
    const violations: GlyphOccurrence[] = [];
    for (const file of MONO_SOURCES) {
      const source = readFileSync(path.join(repoRoot, file), 'utf8');
      violations.push(...scanSource(file, source));
    }
    expect(formatCoverageViolations(violations)).toBe('');
  });

  it('matches each symbol subset cmap to its styles.css unicode-range', () => {
    expect(COVERAGE.symbolProblems).toEqual([]);
  });

  it('reports the file, line, code point, glyph, and fix when a glyph is uncovered', () => {
    const violations = scanSource(
      'src/web/src/example.tsx',
      ["export const line = 'ok';", "export const star = '★';"].join('\n'),
    );
    expect(violations).toEqual([
      {
        file: 'src/web/src/example.tsx',
        line: 2,
        codePoint: 0x2605,
        glyph: '★',
      },
    ]);
    const message = formatCoverageViolations(violations);
    expect(message).toContain('src/web/src/example.tsx:2');
    expect(message).toContain('U+2605');
    expect(message).toContain('★');
    expect(message).toContain('use a covered glyph');
    expect(message).toContain('extend the symbol subset');
    expect(message).toContain('unicode-range');
  });

  it('ignores comments while checking escaped literals', () => {
    const source = [
      '// ★ is only a comment',
      "export const ellipsis = '\\u2026';",
      "export const template = `… \\u{2026}`;",
    ].join('\n');
    expect(formatCoverageViolations(scanSource('src/web/src/example.ts', source))).toBe('');

    const escaped = scanSource('src/web/src/example.ts', "export const star = '\\u2605';");
    expect(escaped).toEqual([
      {
        file: 'src/web/src/example.ts',
        line: 1,
        codePoint: 0x2605,
        glyph: '★',
      },
    ]);
  });

  it('scans JSX text literals', () => {
    const source = [
      'export const View = () => (',
      '  <pre>★ ↳</pre>',
      ');',
    ].join('\n');
    expect(scanSource('src/web/src/example.tsx', source)).toEqual([
      {
        file: 'src/web/src/example.tsx',
        line: 2,
        codePoint: 0x2605,
        glyph: '★',
      },
    ]);
  });

  it('counts JetBrains Mono coverage, not Inter, for ▸', () => {
    expect(COVERAGE.allowed.has(0x25b8)).toBe(true);
    expect(fontCmap(INTER_FACE).has(0x25b8)).toBe(false);
  });
});
