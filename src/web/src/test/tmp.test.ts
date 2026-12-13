import { existsSync, readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { cleanupTmpDirs, tmpDir, tmpRoot } from './tmp';

const webSrc = path.resolve(process.cwd(), 'src');
const EXEMPT = new Set(['test/tmp.ts', 'test/tmp.test.ts']);

/** Every `.ts`/`.tsx` source file under `src/web/src`, relative to that root. */
function sourceFiles(dir = webSrc, base = webSrc): string[] {
  const files: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      files.push(...sourceFiles(full, base));
    } else if (entry.isFile() && /\.tsx?$/.test(entry.name)) {
      files.push(path.relative(base, full));
    }
  }
  return files.sort();
}

const OS_MODULES = new Set(['os', 'node:os']);
const TEMP_DIR_NEEDLES = ['mkdtemp', ['os', 'tmpdir('].join('.')];
const IMPORT_FROM = /\bimport\b(?!\.)([^'"]*?)from\s*['"]([^'"]+)['"]/g;
const REQUIRE_NAMESPACE =
  /\b(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*require\(\s*['"]([^'"]+)['"]\s*\)/g;
const REQUIRE_DESTRUCTURE =
  /\b(?:const|let|var)\s*\{([^}]*)\}\s*=\s*require\(\s*['"]([^'"]+)['"]\s*\)/g;

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** Local names bound to a whole `os` module. */
function osBindings(source: string): string[] {
  const bindings: string[] = [];

  for (const match of source.matchAll(IMPORT_FROM)) {
    if (!OS_MODULES.has(match[2] ?? '')) continue;
    const clause = match[1] ?? '';
    const defaultBinding = /^\s*(?:type\s+)?([A-Za-z_$][\w$]*)\s*(?:,|$)/.exec(clause)?.[1];
    const namespaceBinding = /^\s*\*\s+as\s+([A-Za-z_$][\w$]*)\s*(?:,|$)/.exec(clause)?.[1];
    if (defaultBinding !== undefined) bindings.push(defaultBinding);
    if (namespaceBinding !== undefined) bindings.push(namespaceBinding);
  }

  for (const match of source.matchAll(REQUIRE_NAMESPACE)) {
    if (OS_MODULES.has(match[2] ?? '')) bindings.push(match[1] ?? '');
  }

  return bindings.filter((binding) => binding !== '');
}

/** Reasons `file` may create a host temp dir instead of using `tmpDir()`. */
function tempDirOffenders(file: string, source: string): string[] {
  const offenders: string[] = [];
  const add = (reason: string): void => {
    offenders.push(`${file}: ${reason}; use tmpDir() from test/tmp.ts`);
  };

  for (const needle of TEMP_DIR_NEEDLES) {
    if (source.includes(needle)) add(`contains "${needle}"`);
  }

  for (const match of source.matchAll(IMPORT_FROM)) {
    if (!OS_MODULES.has(match[2] ?? '')) continue;
    if (/\btmpdir\b/.test(match[1] ?? '')) add('imports tmpdir from node:os');
  }

  for (const match of source.matchAll(REQUIRE_DESTRUCTURE)) {
    if (!OS_MODULES.has(match[2] ?? '')) continue;
    if (/\btmpdir\b/.test(match[1] ?? '')) {
      add('destructures tmpdir from require("node:os")');
    }
  }

  for (const binding of osBindings(source)) {
    const name = escapeRegExp(binding);
    if (new RegExp(`\\b${name}\\s*(?:\\?\\.|\\.)\\s*tmpdir\\b`).test(source)) {
      add(`${binding}.tmpdir is used`);
    }
    if (new RegExp(`\\b${name}\\s*\\[\\s*['"]tmpdir['"]\\s*\\]`).test(source)) {
      add(`${binding}["tmpdir"] is used`);
    }
    if (
      new RegExp(
        `\\b(?:const|let|var)\\s*\\{[^}]*\\btmpdir\\b[^}]*\\}\\s*=\\s*${name}\\b`,
      ).test(source)
    ) {
      add(`tmpdir is destructured from ${binding}`);
    }
  }

  return offenders;
}

describe('web test temp dirs', () => {
  it('creates fixtures under one per-file root', () => {
    const first = tmpDir('web-first');
    const second = tmpDir('web-first');

    expect(path.dirname(first)).toBe(tmpRoot());
    expect(path.dirname(second)).toBe(tmpRoot());
    expect(path.basename(tmpRoot())).toMatch(/^aps-web-tests-[A-Za-z0-9]{6}$/);
    expect(first).not.toBe(second);
    expect(path.basename(first)).toMatch(/^web-first-/);
    expect(existsSync(first)).toBe(true);
    expect(existsSync(second)).toBe(true);
  });

  it('removes the per-file root and can run twice', () => {
    const root = tmpRoot();
    expect(existsSync(root)).toBe(true);

    cleanupTmpDirs();
    expect(existsSync(root)).toBe(false);

    cleanupTmpDirs();
    const fresh = tmpRoot();
    expect(fresh).not.toBe(root);
    expect(existsSync(fresh)).toBe(true);
  });

  it('keeps temp-dir creation out of web test files', () => {
    const offenders = sourceFiles()
      .filter((file) => !EXEMPT.has(file))
      .flatMap((file) =>
        tempDirOffenders(file, readFileSync(path.join(webSrc, file), 'utf8')),
      );

    expect(
      offenders,
      'create fixtures with tmpDir() from test/tmp.ts; do not import os.tmpdir or fs.mkdtemp',
    ).toEqual([]);

    expect(sourceFiles()).toEqual(
      expect.arrayContaining(['App.tsx', 'test/tmp.ts', 'test/tmp.test.ts']),
    );

    const rejected = [
      "import { tmpdir } from 'node:os';",
      "import { tmpdir as makeTemp } from 'node:os';",
      "import os from 'node:os';\nos.tmpdir();",
      "import nodeOs from 'node:os';\nnodeOs?.tmpdir();",
      "import * as nodeOs from 'node:os';\nnodeOs['tmpdir']();",
      "import os from 'node:os';\nconst { tmpdir } = os;",
      "const { tmpdir } = require('node:os');",
      "const { tmpdir: makeTemp } = require('node:os');",
      "const nodeOs = require('node:os');\nnodeOs.tmpdir();",
      "import { mkdtemp as makeTemp } from 'node:fs';",
      "os.tmpdir();",
      "mkdtempSync('somewhere');",
    ];
    for (const source of rejected) {
      const found = tempDirOffenders('probe.test.tsx', source);
      expect(found.length, source).toBeGreaterThan(0);
      expect(
        found.every((line) => line.startsWith('probe.test.tsx:')),
        source,
      ).toBe(true);
    }

    const allowed = [
      "import os from 'node:os';\nos.homedir();",
      "import { homedir } from 'node:os';\nhomedir();",
      "import * as os from 'node:os';\nos.platform();",
      "const os = require('node:os');\nos.homedir();",
    ];
    for (const source of allowed) {
      expect(tempDirOffenders('probe.test.tsx', source), source).toEqual([]);
    }
  });
});
