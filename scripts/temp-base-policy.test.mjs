// Offline guard for scripts/temp-base-policy.mjs. Every case injects
// canonicalization, creation, and removal, so no test touches a host temp dir.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  createExternalTempDir,
  defaultFallbackBases,
  isWithin,
  resolveTempBases,
} from './temp-base-policy.mjs';

const repoRoot = fileURLToPath(new URL('../', import.meta.url));

function pathResolve(target) {
  return path.resolve(target);
}

test('isWithin covers the root and descendants but not siblings', () => {
  assert.equal(isWithin('/work/repo', '/work/repo'), true);
  assert.equal(isWithin('/work/repo', '/work/repo/.tmp/file'), true);
  assert.equal(isWithin('/work/repo', '/work/repository'), false);
  assert.equal(isWithin('/work/repo', '/work/repo-sibling'), false);
});

test('default fallbacks keep the documented order and allow the repo parent', () => {
  assert.deepEqual(defaultFallbackBases('/work/repo'), ['/tmp', '/var/tmp', '/work']);
});

test('resolveTempBases deduplicates canonical aliases and marks checkout paths', () => {
  const links = new Map([
    ['/work/repo/.tmp-link', '/work/repo/.tmp'],
    ['/tmp', '/private/tmp'],
    ['/private/tmp', '/private/tmp'],
    ['/tmp/repo-link', '/work/repo/linked'],
  ]);
  const canonicalize = (target) => links.get(pathResolve(target)) ?? pathResolve(target);

  const result = resolveTempBases({
    tmpdir: '/work/repo/.tmp-link',
    repoRoot: '/work/repo',
    fallbacks: [
      '/tmp',
      '/private/tmp',
      '/tmp/repo-link',
      '/var/tmp',
      '/tmp/../tmp',
      '/work',
    ],
    canonicalize,
  });

  assert.equal(result.canonicalRepo, '/work/repo');
  assert.deepEqual(result.bases, [
    { candidate: '/work/repo/.tmp-link', base: '/work/repo/.tmp', insideRepository: true },
    { candidate: '/tmp', base: '/private/tmp', insideRepository: false },
    { candidate: '/tmp/repo-link', base: '/work/repo/linked', insideRepository: true },
    { candidate: '/var/tmp', base: '/var/tmp', insideRepository: false },
    { candidate: '/work', base: '/work', insideRepository: false },
  ]);
});

test('resolveTempBases enumerates missing external bases without checking writability', () => {
  const result = resolveTempBases({
    tmpdir: '/work/repo/.tmp',
    repoRoot: '/work/repo',
    fallbacks: ['/does-not-exist', '/other/missing'],
    canonicalize: pathResolve,
  });

  assert.deepEqual(result.bases, [
    { candidate: '/work/repo/.tmp', base: '/work/repo/.tmp', insideRepository: true },
    { candidate: '/does-not-exist', base: '/does-not-exist', insideRepository: false },
    { candidate: '/other/missing', base: '/other/missing', insideRepository: false },
  ]);
});

test('creation skips checkout bases, deduplicates aliases, and falls through failures', () => {
  const links = new Map([
    ['/tmp', '/private/tmp'],
    ['/private/tmp', '/private/tmp'],
  ]);
  const canonicalize = (target) => links.get(pathResolve(target)) ?? pathResolve(target);
  const attempted = [];

  const created = createExternalTempDir({
    prefix: 'aps-test-',
    label: 'script test temp dir',
    tmpdir: '/work/repo/.tmp',
    repoRoot: '/work/repo',
    fallbacks: ['/tmp', '/private/tmp', '/var/tmp'],
    canonicalize,
    create: (base) => {
      attempted.push(base);
      if (base === '/private/tmp') throw new Error('read-only');
      return path.join(base, 'aps-test-Ready1');
    },
  });

  assert.equal(created, '/var/tmp/aps-test-Ready1');
  assert.deepEqual(attempted, ['/private/tmp', '/var/tmp']);
});

test('a created directory resolving into the checkout is removed before retrying', () => {
  const links = new Map([
    ['/tmp', '/private/tmp'],
    ['/private/tmp/aps-test-Escape', '/work/repo/linked/escape'],
  ]);
  const canonicalize = (target) => links.get(pathResolve(target)) ?? pathResolve(target);
  const removed = [];

  const created = createExternalTempDir({
    prefix: 'aps-test-',
    label: 'server test temp root',
    tmpdir: '/tmp',
    repoRoot: '/work/repo',
    fallbacks: ['/var/tmp'],
    canonicalize,
    create: (base) =>
      base === '/private/tmp'
        ? '/private/tmp/aps-test-Escape'
        : '/var/tmp/aps-test-Ready1',
    remove: (dir) => removed.push(dir),
  });

  assert.equal(created, '/var/tmp/aps-test-Ready1');
  assert.deepEqual(removed, ['/private/tmp/aps-test-Escape']);
});

test('refusal names the caller, TMPDIR, checkout, and every attempted base', () => {
  assert.throws(
    () =>
      createExternalTempDir({
        prefix: 'aps-test-',
        label: 'web test temp root',
        tmpdir: '/work/repo/.tmp',
        repoRoot: '/work/repo',
        fallbacks: ['/work/repo/.other', '/read-only'],
        canonicalize: pathResolve,
        create: () => {
          throw new Error('EACCES: denied');
        },
      }),
    (error) => {
      assert.ok(error instanceof Error);
      assert.match(
        error.message,
        /^Refusing to create web test temp root inside repository \/work\/repo:/,
      );
      assert.match(error.message, /TMPDIR resolves to \/work\/repo\/\.tmp/);
      assert.match(error.message, /\/work\/repo\/\.tmp \(inside repository\)/);
      assert.match(error.message, /\/work\/repo\/\.other \(inside repository\)/);
      assert.match(error.message, /\/read-only \(EACCES: denied\)/);
      assert.match(
        error.message,
        /Set TMPDIR to a directory outside the checkout or make an external temp base writable\./,
      );
      return true;
    },
  );
});

test('all temp consumers import the shared policy instead of duplicating it', () => {
  const consumers = [
    ['scripts/test-tmp.mjs', './temp-base-policy.mjs'],
    ['scripts/clean-test-tmp.mjs', './temp-base-policy.mjs'],
    ['src/server/test/tmp.ts', '../../../scripts/temp-base-policy.mjs'],
    ['src/web/src/test/tmp.ts', '../../../../scripts/temp-base-policy.mjs'],
  ];
  const forbidden = [
    /\bfunction\s+canonicalPath\b/,
    /\bfunction\s+isWithin\b/,
    /\[\s*['"]\/tmp['"]\s*,\s*['"]\/var\/tmp['"]/,
  ];

  for (const [file, specifier] of consumers) {
    const source = readFileSync(path.join(repoRoot, file), 'utf8');
    const escaped = specifier.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    assert.match(source, new RegExp(`from\\s+['"]${escaped}['"]`), file);
    for (const pattern of forbidden) {
      assert.doesNotMatch(source, pattern, `${file} must use the shared temp policy`);
    }
  }
});
