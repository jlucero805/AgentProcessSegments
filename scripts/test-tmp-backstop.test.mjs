import assert from 'node:assert/strict';
import test from 'node:test';
import { createTmpDirLifecycle } from './test-tmp-backstop.mjs';

function saveTmpDir(t) {
  const hadTmpDir = Object.hasOwn(process.env, 'TMPDIR');
  const previousTmpDir = process.env.TMPDIR;
  t.after(() => {
    if (hadTmpDir) process.env.TMPDIR = previousTmpDir;
    else delete process.env.TMPDIR;
  });
}

test('points TMPDIR at the root, restores exact state, and stays coherent across cleanup and recreation', (t) => {
  saveTmpDir(t);
  process.env.TMPDIR = '/inherited';
  const roots = ['/tmp/aps-root-one', '/tmp/aps-root-two'];
  const removed = [];
  let calls = 0;
  const lifecycle = createTmpDirLifecycle({
    createRoot: () => roots[calls++] ?? '/tmp/aps-root-extra',
    remove: (dir) => removed.push(dir),
  });

  const restore = lifecycle.installTmpDirBackstop();
  assert.equal(lifecycle.tmpRoot(), '/tmp/aps-root-one');
  assert.equal(process.env.TMPDIR, '/tmp/aps-root-one');
  restore();
  restore();
  assert.equal(process.env.TMPDIR, '/inherited');

  const restoreAgain = lifecycle.installTmpDirBackstop();
  assert.equal(process.env.TMPDIR, '/tmp/aps-root-one');
  lifecycle.cleanupTmpDirs();
  assert.deepEqual(removed, ['/tmp/aps-root-one']);
  assert.equal(process.env.TMPDIR, '/inherited');

  assert.equal(lifecycle.tmpRoot(), '/tmp/aps-root-two');
  assert.equal(process.env.TMPDIR, '/tmp/aps-root-two');
  restoreAgain();
  assert.equal(process.env.TMPDIR, '/inherited');
  lifecycle.cleanupTmpDirs();
  assert.deepEqual(removed, ['/tmp/aps-root-one', '/tmp/aps-root-two']);
});

test('restores an empty string and an absent TMPDIR distinctly', (t) => {
  saveTmpDir(t);
  const lifecycle = createTmpDirLifecycle({
    createRoot: () => '/tmp/aps-root-state',
    remove: () => {},
  });

  process.env.TMPDIR = '';
  const restoreEmpty = lifecycle.installTmpDirBackstop();
  assert.equal(process.env.TMPDIR, '/tmp/aps-root-state');
  restoreEmpty();
  assert.equal(process.env.TMPDIR, '');

  delete process.env.TMPDIR;
  const restoreAbsent = lifecycle.installTmpDirBackstop();
  assert.equal(process.env.TMPDIR, '/tmp/aps-root-state');
  restoreAbsent();
  assert.equal(Object.hasOwn(process.env, 'TMPDIR'), false);
  assert.equal(process.env.TMPDIR, undefined);
});

test('leaves TMPDIR unchanged when root creation fails', (t) => {
  saveTmpDir(t);
  process.env.TMPDIR = '/inherited';
  const lifecycle = createTmpDirLifecycle({
    createRoot: () => {
      throw new Error('no root');
    },
  });

  assert.throws(() => lifecycle.installTmpDirBackstop(), /no root/);
  assert.equal(process.env.TMPDIR, '/inherited');
});
