import { chmodSync, mkdirSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { dir, file, modeOf } from './repair-fixtures.js';
import { tmpDir } from './tmp.js';

const posixIt = it.skipIf(process.platform === 'win32');

describe('repair fixtures', () => {
  posixIt('creates missing parents with fixture modes under a restrictive umask', () => {
    const root = tmpDir('repair-fixtures');
    chmodSync(root, 0o755);
    const previous = process.umask(0o077);
    try {
      const target = path.join(root, 'dist', 'server', 'app.js');
      file(target, 0o644, '// built\n');

      expect(modeOf(path.join(root, 'dist'))).toBe(0o755);
      expect(modeOf(path.join(root, 'dist', 'server'))).toBe(0o755);
      expect(modeOf(target)).toBe(0o644);
    } finally {
      process.umask(previous);
    }
  });

  posixIt('creates a dir tree with fixture modes under a restrictive umask', () => {
    const parent = path.join(tmpDir('repair-fixtures-dir'), 'private');
    mkdirSync(parent);
    chmodSync(parent, 0o700);
    const previous = process.umask(0o077);
    try {
      const target = path.join(parent, 'run', 'dist');
      dir(target);

      expect(modeOf(parent)).toBe(0o700);
      expect(modeOf(path.join(parent, 'run'))).toBe(0o755);
      expect(modeOf(target)).toBe(0o755);
    } finally {
      process.umask(previous);
    }
  });

  posixIt('leaves an existing parent mode alone', () => {
    const parent = path.join(tmpDir('repair-fixtures-private'), 'private');
    mkdirSync(parent);
    chmodSync(parent, 0o700);
    const target = path.join(parent, 'cutover.log');

    file(target, 0o644, 'log\n');

    expect(modeOf(parent)).toBe(0o700);
    expect(modeOf(target)).toBe(0o644);
  });
});
