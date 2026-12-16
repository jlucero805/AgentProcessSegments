import { randomUUID } from 'node:crypto';
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmdirSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { SCREENSHOT_FIXTURE_ROOT } from '../../../scripts/e2e/screenshot-fixtures.mjs';
import { tempDirOffenders, walkSourceFiles } from '../../../scripts/temp-dir-guard.mjs';
import { walkFiles } from '../src/util/files.js';
import { runProcess } from './run-process.js';
import {
  cleanupTmpDirs,
  createTmpRoot,
  installTmpDirBackstop,
  tmpDir,
  tmpRoot,
} from './tmp.js';

const repo = path.resolve(fileURLToPath(new URL('../../../', import.meta.url)));
const testDir = path.join(repo, 'src', 'server', 'test');
const sweeper = path.join(repo, 'scripts', 'clean-test-tmp.mjs');
const EXEMPT = new Set(['tmp.ts', 'tmp.test.ts']);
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

const SENTINEL_CONTENT = 'clean-test-tmp pinned-root sentinel\n';

interface PinnedRootSentinel {
  path: string;
  cleanup: () => void;
}

/**
 * Place a sentinel inside the real pinned fixture root to prove the sweeper
 * test never deletes it. Creates the root only when absent and cleanup removes
 * only the sentinel (and the created root only when empty).
 */
function createPinnedRootSentinel(): PinnedRootSentinel {
  const root = SCREENSHOT_FIXTURE_ROOT;
  let createdRoot = false;
  let existing: ReturnType<typeof lstatSync> | undefined;
  try {
    existing = lstatSync(root);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }

  if (existing === undefined) {
    mkdirSync(root, { recursive: true });
    createdRoot = true;
  } else if (!existing.isDirectory() || existing.isSymbolicLink()) {
    throw new Error(
      `Refusing to place the sweeper sentinel in ${root}: expected a real directory`,
    );
  }

  const originalTimes =
    existing === undefined ? null : { atime: existing.atime, mtime: existing.mtime };
  const sentinel = path.join(root, `.clean-test-tmp-sentinel-${randomUUID()}`);
  try {
    writeFileSync(sentinel, SENTINEL_CONTENT, { flag: 'wx' });
  } catch (error) {
    if (createdRoot) {
      try {
        rmdirSync(root);
      } catch {
        // Leave a non-empty directory in place.
      }
    }
    throw error;
  }

  return {
    path: sentinel,
    cleanup: () => {
      rmSync(sentinel, { force: true });
      try {
        if (originalTimes !== null) utimesSync(root, originalTimes.atime, originalTimes.mtime);
        else if (createdRoot) rmdirSync(root);
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (code !== 'ENOENT' && code !== 'ENOTEMPTY' && code !== 'EEXIST') throw error;
      }
    },
  };
}

describe('test temp dirs', () => {
  it('creates fixtures under one per-file root', () => {
    const first = tmpDir('guard-first');
    const second = tmpDir('guard-first');
    const setupRoot = tmpRoot();
    const stray = mkdtempSync(path.join(os.tmpdir(), 'stray-'));

    expect(path.dirname(first)).toBe(setupRoot);
    expect(path.dirname(second)).toBe(setupRoot);
    expect(path.basename(setupRoot)).toMatch(/^sbox-tests-/);
    expect(first).not.toBe(second);
    expect(path.basename(first)).toMatch(/^guard-first-/);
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
    expect(process.env.TMPDIR).toBe('');
    cleanupTmpDirs();

    delete process.env.TMPDIR;
    const restoreAbsent = installTmpDirBackstop();
    const absentRoot = tmpRoot();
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
    expect(os.tmpdir()).toBe(recreated);
    expect(process.env.TMPDIR).toBe(recreated);
  });

  it('keeps temp-dir creation out of individual test files', () => {
    const offenders: string[] = [];

    for (const file of walkSourceFiles(testDir, ['.ts'])) {
      if (EXEMPT.has(file)) continue;
      offenders.push(
        ...tempDirOffenders(file, readFileSync(path.join(testDir, file), 'utf8'), {
          message: TEMP_DIR_MESSAGE,
        }),
      );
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
      const found = tempDirOffenders('probe.test.ts', source, { message: TEMP_DIR_MESSAGE });
      expect(found.length, source).toBeGreaterThan(0);
      expect(
        found.every(
          (line) =>
            line.startsWith('probe.test.ts:') && line.endsWith(`; ${TEMP_DIR_MESSAGE}`),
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
        tempDirOffenders('probe.test.ts', source, { message: TEMP_DIR_MESSAGE }),
        source,
      ).toEqual([]);
    }
  });

  it('sweeps stale mkdtemp dirs only, and only with --apply', async ({ signal }) => {
    const sentinel = createPinnedRootSentinel();
    try {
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

      const dryRun = await runSweeper(fixture, ['--older-than', '0', '--root', fixture], signal);
      expect(dryRun).toContain(candidate);
      expect(dryRun).toContain('would remove 1');
      expect(existsSync(candidate)).toBe(true);

      const applied = await runSweeper(
        fixture,
        ['--older-than', '0', '--root', fixture, '--apply'],
        signal,
      );
      expect(applied).toContain('removed 1');
      expect(existsSync(candidate)).toBe(false);
      expect(existsSync(file)).toBe(true);
      expect(existsSync(unrelated)).toBe(true);
      if (linked) {
        expect(existsSync(link)).toBe(true);
        expect(existsSync(target)).toBe(true);
      }

      expect(
        await runSweeper(fixture, ['--older-than', '0', '--root', fixture], signal),
      ).toContain('nothing to prune');

      expect(existsSync(sentinel.path)).toBe(true);
      expect(readFileSync(sentinel.path, 'utf8')).toBe(SENTINEL_CONTENT);
    } finally {
      sentinel.cleanup();
    }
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
