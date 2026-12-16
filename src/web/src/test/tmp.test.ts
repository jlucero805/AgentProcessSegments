import { existsSync, mkdtempSync, readFileSync, realpathSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { tempDirOffenders, walkSourceFiles } from '../../../../scripts/temp-dir-guard.mjs';
import {
  cleanupTmpDirs,
  createTmpRoot,
  installTmpDirBackstop,
  tmpDir,
  tmpRoot,
} from './tmp';

const webSrc = path.resolve(process.cwd(), 'src');
const repo = path.resolve(webSrc, '../../..');
const EXEMPT = new Set(['test/tmp.ts', 'test/tmp.test.ts']);
const TEMP_DIR_MESSAGE = 'use tmpDir() from test/tmp.ts';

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

describe('web test temp dirs', () => {
  it('creates fixtures under one per-file root', () => {
    const first = tmpDir('web-first');
    const second = tmpDir('web-first');
    const setupRoot = tmpRoot();
    const stray = mkdtempSync(path.join(os.tmpdir(), 'stray-'));

    expect(path.dirname(first)).toBe(setupRoot);
    expect(path.dirname(second)).toBe(setupRoot);
    expect(path.basename(setupRoot)).toMatch(/^aps-web-tests-[A-Za-z0-9]{6}$/);
    expect(first).not.toBe(second);
    expect(path.basename(first)).toMatch(/^web-first-/);
    expect(existsSync(first)).toBe(true);
    expect(existsSync(second)).toBe(true);
    expect(os.tmpdir()).toBe(setupRoot);
    expect(process.env.TMPDIR).toBe(setupRoot);
    expect(path.dirname(stray)).toBe(setupRoot);
    expect(isOutsideRepo(setupRoot)).toBe(true);
    expect(isOutsideRepo(first)).toBe(true);
    expect(isOutsideRepo(stray)).toBe(true);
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
        return path.join(base, 'aps-web-tests-Stub01');
      },
    });
    expect(attempted).toEqual([realpathSync(externalBase)]);
    expect(chosen).toBe(path.join(realpathSync(externalBase), 'aps-web-tests-Stub01'));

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

    cleanupTmpDirs();
    expect(existsSync(setupRoot)).toBe(false);
    expect(existsSync(stray)).toBe(false);
    expect(process.env.TMPDIR).not.toBe(setupRoot);

    process.env.TMPDIR = '';
    const restoreEmpty = installTmpDirBackstop();
    const emptyRoot = tmpRoot();
    expect(emptyRoot).not.toBe(setupRoot);
    expect(process.env.TMPDIR).toBe(emptyRoot);
    expect(os.tmpdir()).toBe(emptyRoot);
    restoreEmpty();
    restoreEmpty();
    expect(process.env.TMPDIR).toBe('');
    cleanupTmpDirs();

    delete process.env.TMPDIR;
    const restoreAbsent = installTmpDirBackstop();
    const absentRoot = tmpRoot();
    expect(absentRoot).not.toBe(setupRoot);
    expect(process.env.TMPDIR).toBe(absentRoot);
    expect(os.tmpdir()).toBe(absentRoot);
    restoreAbsent();
    expect(Object.hasOwn(process.env, 'TMPDIR')).toBe(false);
    expect(process.env.TMPDIR).toBeUndefined();
    cleanupTmpDirs();

    process.env.TMPDIR = repo;
    const restoreCheckoutTmpdir = installTmpDirBackstop();
    try {
      const relocated = tmpDir('relocated');
      expect(isOutsideRepo(tmpRoot())).toBe(true);
      expect(isOutsideRepo(relocated)).toBe(true);
      expect(os.tmpdir()).toBe(tmpRoot());
      expect(process.env.TMPDIR).toBe(tmpRoot());
      expect(path.dirname(relocated)).toBe(tmpRoot());
    } finally {
      restoreCheckoutTmpdir();
    }
    expect(process.env.TMPDIR).toBe(repo);
    cleanupTmpDirs();

    const recreated = tmpRoot();
    expect(existsSync(recreated)).toBe(true);
    expect(os.tmpdir()).toBe(recreated);
    expect(process.env.TMPDIR).toBe(recreated);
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
    const sourceFiles = walkSourceFiles(webSrc, ['.ts', '.tsx']);
    const offenders = sourceFiles
      .filter((file) => !EXEMPT.has(file))
      .flatMap((file) =>
        tempDirOffenders(file, readFileSync(path.join(webSrc, file), 'utf8'), {
          message: TEMP_DIR_MESSAGE,
        }),
      );

    expect(
      offenders,
      'create fixtures with tmpDir() from test/tmp.ts; do not import os.tmpdir or fs.mkdtemp',
    ).toEqual([]);

    expect(sourceFiles).toEqual(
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
      "const os = await import('node:os');\nos.tmpdir();",
      "const os = await import('os');\nos.tmpdir();",
      "const { tmpdir } = await import('node:os');",
      "(await import('node:os')).tmpdir();",
      "await import('node:os');",
      "process.getBuiltinModule('os').tmpdir();",
      "process.getBuiltinModule('node:os').tmpdir();",
      "const os = process.getBuiltinModule('node:os');\nos.tmpdir();",
      "process.getBuiltinModule('node:module').createRequire(import.meta.url)('node:os').tmpdir();",
      "const { getBuiltinModule } = process;",
      "import os = require('node:os');\nos.tmpdir();",
      "import os = require('os');\nos?.tmpdir();",
      "import os = require('node:os');\nos['tmpdir']();",
      "import os = require('node:os');\nconst key = 'tmpdir';\nos[key]();",
      "import os from 'node:os';\nconst key = 'tmp' + 'dir';\nos[key]();",
      "import os from 'node:os';\nos['tmp' + 'dir']();",
      "import os from 'node:os';\nos[`tmpdir`]();",
      "import os from 'node:os';\nconst { [key]: makeTemp } = os;",
      "const os = require('node:os');\nconst key = 'tmpdir';\nos[key]();",
      "const { [key]: makeTemp } = require('node:os');",
      "require('node:os')[key]();",
      "require('node:os')['tmp' + 'dir']();",
      "const dir = process.env.TMPDIR;",
      "const dir = process.env['TMPDIR'];",
      "const dir = process.env[\"TMPDIR\"];",
      "const dir = process.env?.TMPDIR;",
      "const dir = process?.env?.TMPDIR;",
      "const { TMPDIR } = process.env;",
      "const { TMPDIR: temp } = process.env;",
    ];
    for (const source of rejected) {
      const found = tempDirOffenders('probe.test.tsx', source, { message: TEMP_DIR_MESSAGE });
      expect(found.length, source).toBeGreaterThan(0);
      expect(
        found.every(
          (line) =>
            line.startsWith('probe.test.tsx:') && line.endsWith(`; ${TEMP_DIR_MESSAGE}`),
        ),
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
      "import os = require('node:os');\nos.homedir();",
      "await import('./local.js');",
      "const home = process.env.HOME;",
    ];
    for (const source of allowed) {
      expect(
        tempDirOffenders('probe.test.tsx', source, { message: TEMP_DIR_MESSAGE }),
        source,
      ).toEqual([]);
    }
  });
});
