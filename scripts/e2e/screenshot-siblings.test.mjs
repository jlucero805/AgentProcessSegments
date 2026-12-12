import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import {
  DEFAULT_SCREENSHOT_SIBLING_AGE_MS,
  sweepStaleScreenshotSiblings,
} from './screenshot-siblings.mjs';
import { createScreenshotStage, SCREENSHOT_STAGE_PREFIX } from './screenshot-output.mjs';

const NOW = 1_700_000_000_000;
const HOUR_MS = 60 * 60_000;

function tempDir(t) {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'aps-screenshot-siblings-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function destination(root, name = 'board.png') {
  return path.join(root, 'docs', name);
}

function sibling(destinationPath, suffix, kind) {
  return path.join(
    path.dirname(destinationPath),
    `.${path.basename(destinationPath)}.${suffix}.${kind}`,
  );
}

function write(file, body, mtime) {
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, body);
  if (mtime !== undefined) {
    const date = new Date(mtime);
    utimesSync(file, date, date);
  }
}

function makeStage(shotsDir, suffix, mtime) {
  const dir = path.join(shotsDir, `${SCREENSHOT_STAGE_PREFIX}${suffix}`);
  mkdirSync(dir, { recursive: true });
  const date = new Date(mtime);
  utimesSync(dir, date, date);
  return dir;
}

test('exports the one-hour default age', () => {
  assert.equal(DEFAULT_SCREENSHOT_SIBLING_AGE_MS, HOUR_MS);
});

test('removes old .tmp and .bak siblings for known destinations only', (t) => {
  const root = tempDir(t);
  const board = destination(root, 'board.png');
  const usage = destination(root, 'usage.png');
  write(board, 'board');
  write(usage, 'usage');

  const oldBoardTmp = sibling(board, 'run-1', 'tmp');
  const oldBoardBak = sibling(board, 'run-1', 'bak');
  const oldUsageTmp = sibling(usage, 'run-2', 'tmp');
  const freshBoardTmp = sibling(board, 'run-3', 'tmp');
  const unrelated = path.join(path.dirname(board), '.notes.tmp');
  const visible = path.join(path.dirname(board), 'board.png.tmp');
  const unknown = sibling(destination(root, 'other.png'), 'run-4', 'tmp');
  const spaced = path.join(path.dirname(board), '.board.png.bad suffix.tmp');
  const directory = sibling(board, 'run-5', 'bak');

  write(oldBoardTmp, 'tmp', NOW - 2 * HOUR_MS);
  write(oldBoardBak, 'bak', NOW - 2 * HOUR_MS);
  write(oldUsageTmp, 'tmp', NOW - 2 * HOUR_MS);
  write(freshBoardTmp, 'tmp', NOW - 10 * 60_000);
  write(unrelated, 'notes', NOW - 2 * HOUR_MS);
  write(visible, 'visible', NOW - 2 * HOUR_MS);
  write(unknown, 'unknown', NOW - 2 * HOUR_MS);
  write(spaced, 'spaced', NOW - 2 * HOUR_MS);
  mkdirSync(directory, { recursive: true });

  const result = sweepStaleScreenshotSiblings({
    destinations: [board, usage],
    now: NOW,
    olderThanMs: HOUR_MS,
  });

  assert.deepEqual(
    new Set(result.removed),
    new Set([path.resolve(oldBoardTmp), path.resolve(oldBoardBak), path.resolve(oldUsageTmp)]),
  );
  assert.deepEqual(result.failed, []);
  assert.equal(readFileSync(board, 'utf8'), 'board');
  assert.equal(readFileSync(usage, 'utf8'), 'usage');
  for (const file of [freshBoardTmp, unrelated, visible, unknown, spaced]) {
    assert.equal(fs.existsSync(file), true, `${file} must remain`);
  }
  assert.equal(fs.statSync(directory).isDirectory(), true);
});

test('removes old .staging-* directories but keeps fresh or file-shaped decoys', (t) => {
  const root = tempDir(t);
  const board = destination(root);
  write(board, 'board');
  const docs = path.dirname(board);

  const oldStage = path.join(docs, `${SCREENSHOT_STAGE_PREFIX}old123`);
  const freshStage = path.join(docs, `${SCREENSHOT_STAGE_PREFIX}new123`);
  const fileDecoy = path.join(docs, `${SCREENSHOT_STAGE_PREFIX}file`);
  const emptySuffix = path.join(docs, SCREENSHOT_STAGE_PREFIX);
  write(path.join(oldStage, 'board.png'), 'staged', NOW - 2 * HOUR_MS);
  write(path.join(oldStage, 'previous', 'board.png'), 'old', NOW - 2 * HOUR_MS);
  write(path.join(freshStage, 'board.png'), 'staged', NOW - 10 * 60_000);
  write(fileDecoy, 'not a directory', NOW - 2 * HOUR_MS);
  mkdirSync(emptySuffix, { recursive: true });
  const oldMtime = new Date(NOW - 2 * HOUR_MS);
  const freshMtime = new Date(NOW - 10 * 60_000);
  utimesSync(oldStage, oldMtime, oldMtime);
  utimesSync(freshStage, freshMtime, freshMtime);
  utimesSync(emptySuffix, oldMtime, oldMtime);

  const result = sweepStaleScreenshotSiblings({
    destinations: [board],
    now: NOW,
    olderThanMs: HOUR_MS,
  });

  assert.deepEqual(result.removed, [path.resolve(oldStage)]);
  assert.deepEqual(result.failed, []);
  assert.equal(fs.existsSync(oldStage), false);
  assert.equal(fs.existsSync(path.join(freshStage, 'board.png')), true);
  assert.equal(fs.existsSync(fileDecoy), true);
  assert.equal(fs.statSync(emptySuffix).isDirectory(), true);
});

test('reports a staging-directory removal failure and continues', (t) => {
  const root = tempDir(t);
  const board = destination(root);
  write(board, 'board');
  const docs = path.dirname(board);
  const stage = path.join(docs, `${SCREENSHOT_STAGE_PREFIX}fail123`);
  write(path.join(stage, 'board.png'), 'staged', NOW - 2 * HOUR_MS);
  const oldMtime = new Date(NOW - 2 * HOUR_MS);
  utimesSync(stage, oldMtime, oldMtime);

  const messages = [];
  const fsSeam = {
    ...fs,
    rmSync(target, options) {
      if (path.resolve(target) === path.resolve(stage)) {
        const error = new Error('injected staging removal failure');
        error.code = 'EACCES';
        throw error;
      }
      return fs.rmSync(target, options);
    },
  };

  const result = sweepStaleScreenshotSiblings({
    destinations: [board],
    now: NOW,
    olderThanMs: HOUR_MS,
    fs: fsSeam,
    log: (message) => messages.push(message),
  });

  assert.deepEqual(result.removed, []);
  assert.equal(result.failed.length, 1);
  assert.equal(result.failed[0].file, path.resolve(stage));
  assert.match(result.failed[0].message, /injected staging removal failure/);
  assert.equal(messages.length, 1);
  assert.equal(fs.existsSync(stage), true);
});

test('keeps a symlink that carries the stage prefix', (t) => {
  const root = tempDir(t);
  const board = destination(root);
  write(board, 'board');
  const docs = path.dirname(board);
  const notes = path.join(docs, 'notes');
  mkdirSync(notes);
  const link = path.join(docs, `${SCREENSHOT_STAGE_PREFIX}link`);
  fs.symlinkSync(notes, link);
  const stamp = new Date(NOW - 2 * HOUR_MS);
  utimesSync(notes, stamp, stamp);
  fs.lutimesSync(link, stamp, stamp);

  const result = sweepStaleScreenshotSiblings({
    destinations: [board],
    now: NOW,
    olderThanMs: HOUR_MS,
  });

  assert.deepEqual(result, { removed: [], failed: [] });
  assert.equal(fs.existsSync(notes), true);
  assert.equal(fs.lstatSync(link).isSymbolicLink(), true);
});

test('recognizes an old stage created by createScreenshotStage', (t) => {
  const root = tempDir(t);
  const board = destination(root);
  write(board, 'board');
  const stage = createScreenshotStage({
    shotsDir: path.dirname(board),
    targets: [{ name: 'board', label: 'docs/screenshots/board.png', file: board }],
  });
  const stamp = new Date(NOW - 2 * HOUR_MS);
  utimesSync(stage.dir, stamp, stamp);

  const result = sweepStaleScreenshotSiblings({
    destinations: [board],
    now: NOW,
    olderThanMs: HOUR_MS,
  });

  assert.deepEqual(result.removed, [path.resolve(stage.dir)]);
  assert.deepEqual(result.failed, []);
  assert.equal(fs.existsSync(stage.dir), false);
});

test('applies the age gate to staging directories', (t) => {
  const root = tempDir(t);
  const board = destination(root);
  write(board, 'board');
  const docs = path.dirname(board);
  const young = makeStage(docs, 'young', NOW - HOUR_MS + 1);
  const boundary = makeStage(docs, 'boundary', NOW - HOUR_MS);
  const future = makeStage(docs, 'future', NOW + 60_000);

  const result = sweepStaleScreenshotSiblings({
    destinations: [board],
    now: NOW,
    olderThanMs: HOUR_MS,
  });

  assert.deepEqual(result.removed, [path.resolve(boundary)]);
  assert.deepEqual(result.failed, []);
  assert.equal(fs.existsSync(young), true);
  assert.equal(fs.existsSync(boundary), false);
  assert.equal(fs.existsSync(future), true);
});

test('treats a staging directory that vanishes before stat or removal as already gone', (t) => {
  const root = tempDir(t);
  const board = destination(root);
  write(board, 'board');
  const docs = path.dirname(board);
  const vanishedOnStat = makeStage(docs, 'stat', NOW - 2 * HOUR_MS);
  const vanishedOnRemove = makeStage(docs, 'remove', NOW - 2 * HOUR_MS);

  const gone = () => {
    const error = new Error('gone');
    error.code = 'ENOENT';
    return error;
  };
  const fsSeam = {
    ...fs,
    lstatSync(file) {
      if (path.resolve(file) === path.resolve(vanishedOnStat)) throw gone();
      return fs.lstatSync(file);
    },
    rmSync(target, options) {
      if (path.resolve(target) === path.resolve(vanishedOnRemove)) throw gone();
      return fs.rmSync(target, options);
    },
  };
  const messages = [];

  const result = sweepStaleScreenshotSiblings({
    destinations: [board],
    now: NOW,
    olderThanMs: HOUR_MS,
    fs: fsSeam,
    log: (message) => messages.push(message),
  });

  assert.deepEqual(result, { removed: [], failed: [] });
  assert.deepEqual(messages, []);
  assert.equal(fs.existsSync(vanishedOnStat), true);
  assert.equal(fs.existsSync(vanishedOnRemove), true);
});

test('keeps the exact age boundary and future mtimes', (t) => {
  const root = tempDir(t);
  const board = destination(root);
  write(board, 'board');

  const boundary = sibling(board, 'boundary', 'tmp');
  const younger = sibling(board, 'younger', 'bak');
  const future = sibling(board, 'future', 'tmp');
  write(boundary, 'boundary');
  write(younger, 'younger');
  write(future, 'future');

  const times = new Map([
    [path.resolve(boundary), NOW - HOUR_MS],
    [path.resolve(younger), NOW - HOUR_MS + 1],
    [path.resolve(future), NOW + 60_000],
  ]);
  const fsSeam = {
    ...fs,
    lstatSync(file) {
      const stats = fs.lstatSync(file);
      const mtimeMs = times.get(path.resolve(file));
      if (mtimeMs === undefined) return stats;
      return Object.assign(Object.create(stats), { mtimeMs });
    },
  };

  const result = sweepStaleScreenshotSiblings({
    destinations: [board],
    now: NOW,
    olderThanMs: HOUR_MS,
    fs: fsSeam,
  });

  assert.deepEqual(result.removed, [path.resolve(boundary)]);
  assert.deepEqual(result.failed, []);
  assert.equal(fs.existsSync(younger), true);
  assert.equal(fs.existsSync(future), true);
});

test('ignores a missing destination directory', (t) => {
  const root = tempDir(t);
  const result = sweepStaleScreenshotSiblings({
    destinations: [path.join(root, 'missing', 'board.png')],
    now: NOW,
    olderThanMs: HOUR_MS,
  });

  assert.deepEqual(result, { removed: [], failed: [] });
});

test('reports an unlink failure and continues with other siblings', (t) => {
  const root = tempDir(t);
  const board = destination(root);
  write(board, 'board');

  const first = sibling(board, 'first', 'tmp');
  const second = sibling(board, 'second', 'tmp');
  write(first, 'first', NOW - 2 * HOUR_MS);
  write(second, 'second', NOW - 2 * HOUR_MS);

  const messages = [];
  let failed = false;
  const fsSeam = {
    ...fs,
    unlinkSync(file) {
      if (!failed && path.resolve(file) === path.resolve(first)) {
        failed = true;
        const error = new Error('injected unlink failure');
        error.code = 'EACCES';
        throw error;
      }
      return fs.unlinkSync(file);
    },
  };

  const result = sweepStaleScreenshotSiblings({
    destinations: [board],
    now: NOW,
    olderThanMs: HOUR_MS,
    fs: fsSeam,
    log: (message) => messages.push(message),
  });

  assert.deepEqual(result.removed, [path.resolve(second)]);
  assert.equal(result.failed.length, 1);
  assert.equal(result.failed[0].file, path.resolve(first));
  assert.match(result.failed[0].message, /injected unlink failure/);
  assert.equal(messages.length, 1);
  assert.equal(fs.existsSync(first), true);
  assert.equal(fs.existsSync(second), false);
});

test('treats a sibling that disappears before stat or unlink as already gone', (t) => {
  const root = tempDir(t);
  const board = destination(root);
  write(board, 'board');

  const vanishedOnStat = sibling(board, 'stat', 'tmp');
  const vanishedOnUnlink = sibling(board, 'unlink', 'bak');
  write(vanishedOnStat, 'stat', NOW - 2 * HOUR_MS);
  write(vanishedOnUnlink, 'unlink', NOW - 2 * HOUR_MS);

  const gone = () => {
    const error = new Error('gone');
    error.code = 'ENOENT';
    return error;
  };
  const fsSeam = {
    ...fs,
    lstatSync(file) {
      if (path.resolve(file) === path.resolve(vanishedOnStat)) throw gone();
      return fs.lstatSync(file);
    },
    unlinkSync(file) {
      if (path.resolve(file) === path.resolve(vanishedOnUnlink)) throw gone();
      return fs.unlinkSync(file);
    },
  };
  const messages = [];

  const result = sweepStaleScreenshotSiblings({
    destinations: [board],
    now: NOW,
    olderThanMs: HOUR_MS,
    fs: fsSeam,
    log: (message) => messages.push(message),
  });

  assert.deepEqual(result, { removed: [], failed: [] });
  assert.deepEqual(messages, []);
  assert.equal(fs.existsSync(vanishedOnStat), true);
  assert.equal(fs.existsSync(vanishedOnUnlink), true);
});

test('reports a directory read failure and sweeps other directories', (t) => {
  const root = tempDir(t);
  const board = destination(root);
  write(board, 'board');
  const old = sibling(board, 'run', 'tmp');
  write(old, 'old', NOW - 2 * HOUR_MS);
  const missing = path.join(root, 'missing', 'board.png');

  const messages = [];
  const fsSeam = {
    ...fs,
    readdirSync(directory, options) {
      if (path.resolve(directory) === path.resolve(path.dirname(missing))) {
        const error = new Error('injected read failure');
        error.code = 'EACCES';
        throw error;
      }
      return fs.readdirSync(directory, options);
    },
  };

  const result = sweepStaleScreenshotSiblings({
    destinations: [board, missing],
    now: NOW,
    olderThanMs: HOUR_MS,
    fs: fsSeam,
    log: (message) => messages.push(message),
  });

  assert.deepEqual(result.removed, [path.resolve(old)]);
  assert.equal(result.failed.length, 1);
  assert.equal(result.failed[0].file, path.dirname(path.resolve(missing)));
  assert.match(result.failed[0].message, /injected read failure/);
  assert.equal(messages.length, 1);
});

test('rejects invalid arguments', () => {
  for (const destinations of [undefined, null, [], ['']]) {
    assert.throws(
      () => sweepStaleScreenshotSiblings({ destinations }),
      /at least one destination|non-empty strings/,
    );
  }
  assert.throws(
    () => sweepStaleScreenshotSiblings({ destinations: ['board.png'], olderThanMs: -1 }),
    /non-negative olderThanMs/,
  );
  assert.throws(
    () =>
      sweepStaleScreenshotSiblings({
        destinations: ['board.png'],
        olderThanMs: Number.NaN,
      }),
    /non-negative olderThanMs/,
  );
  assert.throws(
    () => sweepStaleScreenshotSiblings({ destinations: ['board.png'], now: Number.NaN }),
    /finite now/,
  );
});
