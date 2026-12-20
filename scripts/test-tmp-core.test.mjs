import assert from 'node:assert/strict';
import { existsSync, mkdirSync, realpathSync, rmSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import {
  createFixtureDir,
  createOutsideRepoDir,
  resolveScanRoots,
} from './test-tmp-core.mjs';
import { testTmpDir } from './test-tmp.mjs';

function fixture(t) {
  const root = testTmpDir('aps-test-tmp-core-');
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
}

test('skips an inside-repo TMPDIR and tries deduplicated fallbacks in order', (t) => {
  const root = fixture(t);
  const repo = path.join(root, 'repo');
  const inside = path.join(repo, '.tmp');
  const first = path.join(root, 'first');
  const second = path.join(root, 'second');
  for (const dir of [inside, first, second]) mkdirSync(dir, { recursive: true });

  const attempted = [];
  const chosen = createOutsideRepoDir({
    tmpdir: inside,
    repoRoot: repo,
    fallbacks: [first, first, second],
    mkdtempPrefix: 'aps-core-',
    create: (base) => {
      attempted.push(base);
      if (base === realpathSync(first)) throw new Error('first unavailable');
      return path.join(base, 'aps-core-chosen');
    },
  });

  assert.deepEqual(attempted, [realpathSync(first), realpathSync(second)]);
  assert.equal(chosen, path.join(realpathSync(second), 'aps-core-chosen'));
});

test('removes a result resolving inside the checkout and tries the next fallback', (t) => {
  const root = fixture(t);
  const repo = path.join(root, 'repo');
  const first = path.join(root, 'first');
  const second = path.join(root, 'second');
  const bad = path.join(repo, 'escaped');
  for (const dir of [first, second, bad]) mkdirSync(dir, { recursive: true });

  let calls = 0;
  const result = createOutsideRepoDir({
    tmpdir: first,
    repoRoot: repo,
    fallbacks: [second],
    mkdtempPrefix: 'aps-core-',
    create: (base) => {
      calls += 1;
      if (calls === 1) return bad;
      return path.join(base, 'aps-core-good');
    },
  });

  assert.equal(calls, 2);
  assert.equal(existsSync(bad), false);
  assert.equal(result, path.join(realpathSync(second), 'aps-core-good'));
});

test('fails with one actionable error when every candidate fails', (t) => {
  const root = fixture(t);
  const repo = path.join(root, 'repo');
  const outside = path.join(root, 'outside');
  const inside = path.join(repo, '.tmp');
  const blocked = path.join(repo, '.other');
  for (const dir of [repo, outside]) mkdirSync(dir, { recursive: true });

  const attempted = [];
  assert.throws(
    () =>
      createOutsideRepoDir({
        tmpdir: inside,
        repoRoot: repo,
        fallbacks: [blocked, outside],
        mkdtempPrefix: 'aps-core-',
        create: (base) => {
          attempted.push(base);
          throw new Error('not writable');
        },
        label: 'core test temp root',
      }),
    (error) => {
      assert(error instanceof Error);
      for (const text of [
        'core test temp root',
        'TMPDIR',
        realpathSync(repo),
        inside,
        blocked,
        outside,
        'not writable',
        'outside the checkout',
      ]) {
        assert.ok(error.message.includes(text), `missing ${JSON.stringify(text)}`);
      }
      return true;
    },
  );
  assert.deepEqual(attempted, [realpathSync(outside)]);
});

test('rejects unsafe fixture prefixes before creating a directory', (t) => {
  const root = fixture(t);
  const repo = path.join(root, 'repo');
  const fixtureRoot = path.join(root, 'fixture');
  for (const dir of [repo, fixtureRoot]) mkdirSync(dir);

  for (const prefix of ['', '.', '..', path.join(root, 'absolute'), 'nested/label', 'nested\\label']) {
    let called = false;
    assert.throws(
      () =>
        createFixtureDir({
          root: fixtureRoot,
          prefix,
          repoRoot: repo,
          create: () => {
            called = true;
            return fixtureRoot;
          },
        }),
      /tmpDir prefix must be one path label/,
      prefix,
    );
    assert.equal(called, false, prefix);
  }
});

test('removes and rejects fixture children that are the root, escape, or land in the repo', (t) => {
  const root = fixture(t);
  const repo = path.join(root, 'repo');
  mkdirSync(repo);

  for (const kind of ['root', 'escape', 'repo']) {
    const fixtureRoot = path.join(root, `fixture-${kind}`);
    mkdirSync(fixtureRoot);
    let target;
    if (kind === 'root') {
      target = fixtureRoot;
    } else if (kind === 'escape') {
      target = path.join(root, `escaped-${kind}`);
      mkdirSync(target);
    } else {
      target = path.join(repo, `inside-${kind}`);
      mkdirSync(target);
    }

    assert.throws(
      () =>
        createFixtureDir({
          root: fixtureRoot,
          prefix: 'child',
          repoRoot: repo,
          create: () => target,
        }),
      /Refusing to return test fixture directory/,
    );
    assert.equal(existsSync(target), false, kind);
  }

  const fixtureRoot = path.join(root, 'fixture-ok');
  mkdirSync(fixtureRoot);
  const created = createFixtureDir({ root: fixtureRoot, prefix: 'child', repoRoot: repo });
  assert.equal(path.dirname(created), fixtureRoot);
  assert.match(path.basename(created), /^child-/);
});

test('resolveScanRoots scans only the configured root when it is outside the checkout', () => {
  const scan = resolveScanRoots({
    root: '/tmp/fixtures',
    repoRoot: '/work/repo',
    fallbacks: ['/tmp', '/var/tmp', '/work'],
    canonicalize: (target) => path.resolve(target),
  });

  assert.deepEqual(scan, {
    checkoutLocal: false,
    repoRoot: '/work/repo',
    root: '/tmp/fixtures',
    fallbackRoots: [],
    roots: ['/tmp/fixtures'],
  });
});

test('resolveScanRoots adds deduplicated external fallbacks for a checkout-local root', () => {
  const scan = resolveScanRoots({
    root: '/work/repo/.tmp',
    repoRoot: '/work/repo',
    fallbacks: ['/tmp', '/var/tmp', '/work', '/work/repo/fallback', '/tmp/../tmp'],
    canonicalize: (target) => path.resolve(target),
  });

  assert.deepEqual(scan, {
    checkoutLocal: true,
    repoRoot: '/work/repo',
    root: '/work/repo/.tmp',
    fallbackRoots: ['/tmp', '/var/tmp', '/work'],
    roots: ['/work/repo/.tmp', '/tmp', '/var/tmp', '/work'],
  });
});
