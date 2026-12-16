import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { isPathInside } from '../src/util/files.js';

const root = path.resolve('/tmp/aps-root');

describe('isPathInside', () => {
  it('accepts direct children and nested descendants', () => {
    expect(isPathInside(root, path.join(root, 'file.txt'))).toBe(true);
    expect(isPathInside(root, path.join(root, 'nested', 'deeper', 'file.txt'))).toBe(true);
  });

  it('rejects the parent, outside paths, prefix siblings, and unrelated absolute paths', () => {
    expect(isPathInside(root, root)).toBe(false);
    expect(isPathInside(root, path.join(root, '..', 'other', 'file.txt'))).toBe(false);
    expect(isPathInside(root, path.join(`${root}-sibling`, 'file.txt'))).toBe(false);
    expect(isPathInside(root, path.resolve('/etc/passwd'))).toBe(false);
  });
});
