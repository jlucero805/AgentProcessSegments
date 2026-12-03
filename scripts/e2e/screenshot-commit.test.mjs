import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { commitScreenshotSet } from './screenshot-commit.mjs';

function tempDir(t) {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'aps-screenshot-commit-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function write(file, body) {
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, body);
}

function stagedEntries(root, names) {
  return names.map((name) => ({
    staged: path.join(root, 'staged', name),
    destination: path.join(root, 'docs', name),
  }));
}

function hiddenSiblings(dir) {
  return readdirSync(dir).filter((name) => name.endsWith('.tmp') || name.endsWith('.bak'));
}

function failingCopyFs(failAt) {
  let copied = 0;
  return {
    ...fs,
    copyFileSync(source, destination) {
      if (destination.endsWith('.tmp')) {
        copied += 1;
        if (copied === failAt) throw new Error('injected copy failure');
      }
      return fs.copyFileSync(source, destination);
    },
  };
}

function failingRenameFs(failAt) {
  let renamed = 0;
  let failed = false;
  return {
    ...fs,
    renameSync(source, destination) {
      if (!failed) {
        renamed += 1;
        if (renamed === failAt) {
          failed = true;
          throw new Error('injected rename failure');
        }
      }
      return fs.renameSync(source, destination);
    },
  };
}

function failingRenameAndRestoreFs(failAt) {
  let renamed = 0;
  let failed = false;
  return {
    ...fs,
    renameSync(source, destination) {
      if (!failed) {
        renamed += 1;
        if (renamed === failAt) {
          failed = true;
          throw new Error('injected rename failure');
        }
      } else if (source.endsWith('.bak')) {
        throw new Error('injected restore failure');
      }
      return fs.renameSync(source, destination);
    },
  };
}

test('commits every staged file and leaves no hidden siblings', (t) => {
  const root = tempDir(t);
  const entries = stagedEntries(root, ['board.png', 'usage.png']);
  write(entries[0].staged, 'new board');
  write(entries[1].staged, 'new usage');
  write(entries[0].destination, 'old board');
  write(entries[1].destination, 'old usage');

  commitScreenshotSet({ entries, suffix: 'run-1' });

  assert.equal(readFileSync(entries[0].destination, 'utf8'), 'new board');
  assert.equal(readFileSync(entries[1].destination, 'utf8'), 'new usage');
  assert.deepEqual(readdirSync(path.dirname(entries[0].destination)).sort(), [
    'board.png',
    'usage.png',
  ]);
});

test('creates a destination directory for a new image', (t) => {
  const root = tempDir(t);
  const staged = path.join(root, 'staged', 'kb.png');
  const destination = path.join(root, 'new-docs', 'kb.png');
  write(staged, 'new kb');

  commitScreenshotSet({ entries: [{ staged, destination }], suffix: 'run-2' });

  assert.equal(readFileSync(destination, 'utf8'), 'new kb');
  assert.deepEqual(readdirSync(path.dirname(destination)), ['kb.png']);
});

test('a missing staged file is rejected before any destination changes', (t) => {
  const root = tempDir(t);
  const entries = stagedEntries(root, ['board.png', 'usage.png']);
  write(entries[0].staged, 'new board');
  write(entries[0].destination, 'old board');
  write(entries[1].destination, 'old usage');

  assert.throws(
    () => commitScreenshotSet({ entries, suffix: 'run-3' }),
    /staged screenshot is missing/,
  );

  assert.equal(readFileSync(entries[0].destination, 'utf8'), 'old board');
  assert.equal(readFileSync(entries[1].destination, 'utf8'), 'old usage');
  assert.deepEqual(hiddenSiblings(path.dirname(entries[0].destination)), []);
});

test('duplicate staged or destination paths are rejected', (t) => {
  const root = tempDir(t);
  const entries = stagedEntries(root, ['board.png', 'usage.png']);
  write(entries[0].staged, 'new board');
  write(entries[1].staged, 'new usage');
  write(entries[0].destination, 'old board');
  write(entries[1].destination, 'old usage');

  assert.throws(
    () =>
      commitScreenshotSet({
        entries: [entries[0], { ...entries[1], destination: entries[0].destination }],
        suffix: 'run-4',
      }),
    /duplicate screenshot destination/,
  );
  assert.throws(
    () =>
      commitScreenshotSet({
        entries: [entries[0], { ...entries[1], staged: entries[0].staged }],
        suffix: 'run-5',
      }),
    /duplicate staged screenshot/,
  );

  assert.equal(readFileSync(entries[0].destination, 'utf8'), 'old board');
  assert.deepEqual(hiddenSiblings(path.dirname(entries[0].destination)), []);
});

test('a copy failure while preparing leaves every original untouched', (t) => {
  const root = tempDir(t);
  const entries = stagedEntries(root, ['board.png', 'usage.png']);
  write(entries[0].staged, 'new board');
  write(entries[1].staged, 'new usage');
  write(entries[0].destination, 'old board');
  write(entries[1].destination, 'old usage');

  assert.throws(
    () =>
      commitScreenshotSet({
        entries,
        suffix: 'run-6',
        fs: failingCopyFs(2),
      }),
    /injected copy failure/,
  );

  assert.equal(readFileSync(entries[0].destination, 'utf8'), 'old board');
  assert.equal(readFileSync(entries[1].destination, 'utf8'), 'old usage');
  assert.deepEqual(hiddenSiblings(path.dirname(entries[0].destination)), []);
});

test('a rename failure restores files that were already replaced', (t) => {
  const root = tempDir(t);
  const entries = stagedEntries(root, ['board.png', 'usage.png']);
  write(entries[0].staged, 'new board');
  write(entries[1].staged, 'new usage');
  write(entries[0].destination, 'old board');
  write(entries[1].destination, 'old usage');

  assert.throws(
    () =>
      commitScreenshotSet({
        entries,
        suffix: 'run-7',
        fs: failingRenameFs(2),
      }),
    /injected rename failure/,
  );

  assert.equal(readFileSync(entries[0].destination, 'utf8'), 'old board');
  assert.equal(readFileSync(entries[1].destination, 'utf8'), 'old usage');
  assert.deepEqual(hiddenSiblings(path.dirname(entries[0].destination)), []);
});

test('rollback removes a destination that had no previous image', (t) => {
  const root = tempDir(t);
  const entries = stagedEntries(root, ['new.png', 'board.png']);
  write(entries[0].staged, 'new image');
  write(entries[1].staged, 'new board');
  write(entries[1].destination, 'old board');

  assert.throws(
    () =>
      commitScreenshotSet({
        entries,
        suffix: 'run-8',
        fs: failingRenameFs(2),
      }),
    /injected rename failure/,
  );

  assert.equal(fs.existsSync(entries[0].destination), false);
  assert.equal(readFileSync(entries[1].destination, 'utf8'), 'old board');
  assert.deepEqual(hiddenSiblings(path.dirname(entries[1].destination)), []);
});

test('a failed restore preserves the backup for manual recovery', (t) => {
  const root = tempDir(t);
  const entries = stagedEntries(root, ['board.png', 'usage.png']);
  write(entries[0].staged, 'new board');
  write(entries[1].staged, 'new usage');
  write(entries[0].destination, 'old board');
  write(entries[1].destination, 'old usage');

  assert.throws(
    () =>
      commitScreenshotSet({
        entries,
        suffix: 'run-9',
        fs: failingRenameAndRestoreFs(2),
      }),
    (error) => {
      assert.ok(error instanceof AggregateError);
      assert.match(error.message, /failed to commit the screenshot set/);
      return true;
    },
  );

  const dir = path.dirname(entries[0].destination);
  const backups = readdirSync(dir).filter((name) => name.endsWith('.bak'));
  assert.equal(backups.length, 1, 'the un-restored backup must remain for recovery');
  assert.equal(readFileSync(path.join(dir, backups[0]), 'utf8'), 'old board');
  assert.notEqual(readFileSync(entries[0].destination, 'utf8'), 'old board');
  assert.deepEqual(
    readdirSync(dir).filter((name) => name.endsWith('.tmp')),
    [],
  );
});
