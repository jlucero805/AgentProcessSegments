import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import { BUILD_TARGETS, checkBuildFreshness } from './build-freshness.mjs';

const ROOT = '/repo';
const BUILD_MTIME = 1_000;
const OLDER = 900;
const NEWER = 1_001;

function tree(overrides = {}) {
  return {
    'src/web/dist/index.html': BUILD_MTIME,
    'src/web/src/App.tsx': OLDER,
    'src/server/dist/app.js': BUILD_MTIME,
    'src/server/src/app.ts': OLDER,
    ...overrides,
  };
}

/** A fake filesystem keyed by root-relative path. */
function fakeFs(files) {
  const stat = (file) => {
    const relative = path.relative(ROOT, file);
    if (!Object.hasOwn(files, relative)) {
      throw Object.assign(new Error(`ENOENT: ${file}`), { code: 'ENOENT' });
    }
    return { mtimeMs: files[relative] };
  };
  const walk = (dir) => {
    const relativeDir = path.relative(ROOT, dir);
    const prefix = `${relativeDir}${path.sep}`;
    const found = Object.keys(files).filter((file) => file.startsWith(prefix));
    if (found.length === 0) {
      throw Object.assign(new Error(`ENOENT: ${dir}`), { code: 'ENOENT' });
    }
    return found.map((file) => path.join(ROOT, file));
  };
  return { stat, walk };
}

function check(files) {
  return checkBuildFreshness({ root: ROOT, ...fakeFs(files) });
}

test('build freshness reports a fresh web and server tree', () => {
  assert.deepEqual(check(tree()), { ok: true });
});

test('equal source and artifact mtimes count as fresh', () => {
  assert.deepEqual(check(tree({ 'src/web/src/App.tsx': BUILD_MTIME })), { ok: true });
});

test('a newer web source is reported', () => {
  assert.deepEqual(check(tree({ 'src/web/src/App.tsx': NEWER })), {
    ok: false,
    problems: ['web: src/web/src/App.tsx is newer than src/web/dist/index.html'],
  });
});

test('a newer server source is reported', () => {
  assert.deepEqual(check(tree({ 'src/server/src/app.ts': NEWER })), {
    ok: false,
    problems: ['server: src/server/src/app.ts is newer than src/server/dist/app.js'],
  });
});

test('both stale builds are reported in target order', () => {
  assert.deepEqual(
    check(tree({ 'src/web/src/App.tsx': NEWER, 'src/server/src/app.ts': NEWER })),
    {
      ok: false,
      problems: [
        'web: src/web/src/App.tsx is newer than src/web/dist/index.html',
        'server: src/server/src/app.ts is newer than src/server/dist/app.js',
      ],
    },
  );
});

test('a missing web artifact is reported', () => {
  const files = tree();
  delete files['src/web/dist/index.html'];
  assert.deepEqual(check(files), {
    ok: false,
    problems: ['web: src/web/dist/index.html is missing'],
  });
});

test('a missing server artifact is reported', () => {
  const files = tree();
  delete files['src/server/dist/app.js'];
  assert.deepEqual(check(files), {
    ok: false,
    problems: ['server: src/server/dist/app.js is missing'],
  });
});

test('a missing source directory is reported', () => {
  const files = tree();
  delete files['src/server/src/app.ts'];
  assert.deepEqual(check(files), {
    ok: false,
    problems: ['server: src/server/src is missing'],
  });
});

test('a newer web test file does not make the build stale', () => {
  assert.deepEqual(check(tree({ 'src/web/src/App.test.tsx': NEWER })), { ok: true });
});

test('a newer root build input makes both targets stale', () => {
  assert.deepEqual(check(tree({ 'package-lock.json': NEWER })), {
    ok: false,
    problems: [
      'web: package-lock.json is newer than src/web/dist/index.html',
      'server: package-lock.json is newer than src/server/dist/app.js',
    ],
  });
});

test('the configured targets match the artifacts screenshots consumes', () => {
  assert.deepEqual(
    BUILD_TARGETS.map((target) => [target.name, target.artifact]),
    [
      ['web', 'src/web/dist/index.html'],
      ['server', 'src/server/dist/app.js'],
    ],
  );
});
