import { existsSync, mkdirSync, readdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { walkFiles } from '../src/util/files.js';
import { runProcess } from './run-process.js';
import { tmpDir, tmpRoot } from './tmp.js';

const repo = path.resolve(fileURLToPath(new URL('../../../', import.meta.url)));
const testDir = path.join(repo, 'src', 'server', 'test');
const sweeper = path.join(repo, 'scripts', 'clean-test-tmp.mjs');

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
  });

  it('keeps temp-dir creation out of individual test files', () => {
    const needles = ['mkdtemp', ['os', 'tmpdir('].join('.')];
    const files = readdirSync(testDir).filter(
      (name) => name.endsWith('.ts') && name !== 'tmp.ts' && name !== 'tmp.test.ts',
    );

    for (const name of files) {
      const source = readFileSync(path.join(testDir, name), 'utf8');
      for (const needle of needles) {
        expect(source, `${name} should use tmpDir() from test/tmp.ts`).not.toContain(needle);
      }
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
  });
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
