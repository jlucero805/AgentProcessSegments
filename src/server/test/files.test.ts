import {
  mkdirSync,
  readFileSync,
  readdirSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { writePrivateFile } from '../src/util/files.js';
import { modeOf, tmpDir } from './tmp.js';

function tempNames(dir: string): string[] {
  return readdirSync(dir).filter((name) => name.includes('.tmp-'));
}

describe('writePrivateFile', () => {
  it('writes contents owner-only and leaves no temp file', () => {
    const dir = tmpDir('files');
    const file = path.join(dir, 'nested', 'config.json');

    writePrivateFile(file, '{"ok":true}\n');

    expect(readFileSync(file, 'utf8')).toBe('{"ok":true}\n');
    expect(tempNames(path.dirname(file))).toEqual([]);
    if (process.platform !== 'win32') expect(modeOf(file)).toBe(0o600);
  });

  it('removes the temp file when rename fails and leaves the target untouched', () => {
    const dir = tmpDir('files');
    const target = path.join(dir, 'config.json');
    const sentinel = path.join(target, 'keep.txt');
    mkdirSync(target);
    writeFileSync(sentinel, 'keep\n');

    let failure: unknown;
    try {
      writePrivateFile(target, 'secret\n');
    } catch (error) {
      failure = error;
    }

    expect(failure).toBeInstanceOf(Error);
    expect((failure as NodeJS.ErrnoException).code).toMatch(/^E[A-Z]+$/);
    expect(statSync(target).isDirectory()).toBe(true);
    expect(readFileSync(sentinel, 'utf8')).toBe('keep\n');
    expect(tempNames(dir)).toEqual([]);
  });
});
