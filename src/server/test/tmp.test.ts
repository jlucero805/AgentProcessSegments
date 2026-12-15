import {
  existsSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { walkFiles } from '../src/util/files.js';
import { runProcess } from './run-process.js';
import { cleanupTmpDirs, createTmpRoot, tmpDir, tmpRoot } from './tmp.js';

const repo = path.resolve(fileURLToPath(new URL('../../../', import.meta.url)));
const testDir = path.join(repo, 'src', 'server', 'test');
const sweeper = path.join(repo, 'scripts', 'clean-test-tmp.mjs');

function isWithin(parent: string, child: string): boolean {
  const relative = path.relative(parent, child);
  return (
    relative === '' ||
    (relative !== '..' &&
      !relative.startsWith(`..${path.sep}`) &&
      !path.isAbsolute(relative))
  );
}

function isOutsideRepo(target: string): boolean {
  return !isWithin(realpathSync(repo), realpathSync(target));
}

async function runSweeper(
  tmpDirPath: string,
  args: string[],
  signal: AbortSignal,
): Promise<string> {
  const result = await runProcess(process.execPath, [sweeper, ...args], {
    env: { ...process.env, TMPDIR: tmpDirPath },
    signal,
  });
  return result.stdout;
}

const OS_MODULES = new Set(['os', 'node:os']);
const TEMP_DIR_NEEDLES = ['mkdtemp', ['os', 'tmpdir('].join('.')];
/** Building a require in an ESM test exists only to launder a banned module. */
const REQUIRE_FACTORY_NEEDLES = ['createRequire'];
/** `require('node:os').tmpdir` with a dot, optional dot, or literal bracket. */
const CHAINED_OS_REQUIRE =
  /(?<![.\w$])require\s*\(\s*['"](?:node:os|os)['"]\s*\)\s*(?:\?\.|\.)?\s*(?:tmpdir\b|\[\s*['"]tmpdir['"]\s*\])/;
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

  for (const needle of REQUIRE_FACTORY_NEEDLES) {
    if (source.includes(needle)) add(`builds a require with ${needle}`);
  }

  if (CHAINED_OS_REQUIRE.test(source)) {
    add('calls tmpdir inline from require("node:os")');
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

describe('test temp dirs', () => {
  it('creates fixtures under one per-file root', () => {
    const first = tmpDir('guard-first');
    const second = tmpDir('guard-first');

    expect(path.dirname(first)).toBe(tmpRoot());
    expect(path.dirname(second)).toBe(tmpRoot());
    expect(path.basename(tmpRoot())).toMatch(/^sbox-tests-/);
    expect(first).not.toBe(second);
    expect(path.basename(first)).toMatch(/^guard-first-/);
    expect(existsSync(first)).toBe(true);
    expect(existsSync(second)).toBe(true);
    expect(isOutsideRepo(tmpRoot())).toBe(true);
    expect(isOutsideRepo(first)).toBe(true);
    expect(() => tmpDir('../escape')).toThrow(/prefix/);
    expect(() => tmpDir('nested/label')).toThrow(/prefix/);

    const fakeRepo = tmpDir('fake-repo');
    const externalBase = tmpDir('external-base');
    const attempted: string[] = [];
    const chosen = createTmpRoot({
      tmpdir: path.join(fakeRepo, '.tmp'),
      repoRoot: fakeRepo,
      fallbacks: [externalBase],
      create: (base) => {
        attempted.push(base);
        return path.join(base, 'sbox-tests-Stub01');
      },
    });
    expect(attempted).toEqual([realpathSync(externalBase)]);
    expect(chosen).toBe(path.join(realpathSync(externalBase), 'sbox-tests-Stub01'));

    const blockedTemp = path.join(fakeRepo, '.tmp');
    const blockedFallback = path.join(fakeRepo, '.other');
    let refusal: unknown;
    try {
      createTmpRoot({
        tmpdir: blockedTemp,
        repoRoot: fakeRepo,
        fallbacks: [blockedFallback],
      });
    } catch (error) {
      refusal = error;
    }
    expect(refusal).toBeInstanceOf(Error);
    const message = (refusal as Error).message;
    expect(message).toContain('TMPDIR');
    expect(message).toContain(blockedTemp);
    expect(message).toContain(blockedFallback);
    expect(message).toContain(realpathSync(fakeRepo));
    expect(message).toMatch(/outside the checkout/);

    const priorTmpdir = process.env.TMPDIR;
    try {
      cleanupTmpDirs();
      process.env.TMPDIR = repo;
      const relocated = tmpDir('relocated');
      expect(isOutsideRepo(tmpRoot())).toBe(true);
      expect(isOutsideRepo(relocated)).toBe(true);
      expect(path.dirname(relocated)).toBe(tmpRoot());
    } finally {
      cleanupTmpDirs();
      if (priorTmpdir === undefined) delete process.env.TMPDIR;
      else process.env.TMPDIR = priorTmpdir;
    }
  });

  it('keeps temp-dir creation out of individual test files', () => {
    const offenders: string[] = [];

    for (const file of walkFiles(testDir)) {
      if (!file.endsWith('.ts')) continue;
      if (file === 'tmp.ts' || file === 'tmp.test.ts') continue;
      offenders.push(...tempDirOffenders(file, readFileSync(path.join(testDir, file), 'utf8')));
    }

    expect(
      offenders,
      'create fixtures with tmpDir() from test/tmp.ts; do not import os.tmpdir or fs.mkdtemp',
    ).toEqual([]);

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
      "require('node:os').tmpdir();",
      "require('os').tmpdir();",
      "require('node:os')?.tmpdir();",
      "require('node:os')['tmpdir']();",
      "const dir = require('node:os').tmpdir;",
      "import { createRequire } from 'node:module';",
      "import { createRequire as makeRequire } from 'node:module';",
      "import * as nodeModule from 'node:module';\nnodeModule.createRequire(import.meta.url);",
      "const { createRequire } = await import('node:module');",
      "createRequire(import.meta.url)('node:os').tmpdir();",
    ];
    for (const source of rejected) {
      const found = tempDirOffenders('probe.test.ts', source);
      expect(found.length, source).toBeGreaterThan(0);
      expect(
        found.every((line) => line.startsWith('probe.test.ts:')),
        source,
      ).toBe(true);
    }

    const allowed = [
      "import os from 'node:os';\nos.homedir();",
      "import { homedir } from 'node:os';\nhomedir();",
      "import * as os from 'node:os';\nos.platform();",
      "const os = require('node:os');\nos.homedir();",
      "require('node:os').homedir();",
      "const after = h.repo.require(requestId);",
    ];
    for (const source of allowed) {
      expect(tempDirOffenders('probe.test.ts', source), source).toEqual([]);
    }
  });

  it('sweeps stale mkdtemp dirs only, and only with --apply', async ({ signal }) => {
    const fixture = tmpDir('sweeper');
    const candidate = path.join(fixture, 'aps-test-AAAAAA');
    mkdirSync(candidate);
    writeFileSync(path.join(candidate, 'payload.txt'), 'inside\n');

    const file = path.join(fixture, 'sbox-test-BBBBBB');
    writeFileSync(file, 'not a directory\n');
    const unrelated = path.join(fixture, 'keep-me');
    mkdirSync(unrelated);

    const target = path.join(fixture, 'target');
    mkdirSync(target);
    const link = path.join(fixture, 'sbox-test-CCCCCC');
    let linked = false;
    try {
      symlinkSync(target, link);
      linked = true;
    } catch {
      // Some filesystems do not allow symlinks for the test user.
    }

    const dryRun = await runSweeper(fixture, ['--older-than', '0'], signal);
    expect(dryRun).toContain(candidate);
    expect(dryRun).toContain('would remove 1');
    expect(existsSync(candidate)).toBe(true);

    const applied = await runSweeper(fixture, ['--older-than', '0', '--apply'], signal);
    expect(applied).toContain('removed 1');
    expect(existsSync(candidate)).toBe(false);
    expect(existsSync(file)).toBe(true);
    expect(existsSync(unrelated)).toBe(true);
    if (linked) {
      expect(existsSync(link)).toBe(true);
      expect(existsSync(target)).toBe(true);
    }

    expect(await runSweeper(fixture, ['--older-than', '0'], signal)).toContain(
      'nothing to prune',
    );
  }, 30_000);
});

describe('mode helper source guard', () => {
  it('keeps modeOf in tmp.ts and rejects inline permission masks', () => {
    const localDefinition = /\b(?:function|const|let|var)\s+modeOf\b/;
    const inlineMask = /\.mode\s*&\s*(?:0o777|0x1ff|511)\b/;
    const offenders: string[] = [];

    for (const file of walkFiles(testDir)) {
      if (!file.endsWith('.ts')) continue;
      if (file === 'tmp.ts' || file === 'tmp.test.ts') continue;
      const lines = readFileSync(path.join(testDir, file), 'utf8').split('\n');
      lines.forEach((line, index) => {
        const trimmed = line.trimStart();
        if (trimmed.startsWith('//') || trimmed.startsWith('*') || trimmed.startsWith('/*')) {
          return;
        }
        if (localDefinition.test(line)) {
          offenders.push(`${file}:${index + 1} defines modeOf locally; import it from ./tmp.js`);
        }
        if (inlineMask.test(line)) {
          offenders.push(`${file}:${index + 1} masks permission bits inline; use modeOf()`);
        }
      });
    }

    expect(
      offenders,
      'import modeOf() from test/tmp.ts; do not define local copies or mask mode bits inline',
    ).toEqual([]);
  });
});
