import assert from 'node:assert/strict';
import {
  existsSync,
  lstatSync,
  lutimesSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  assertPngSize,
  commitScreenshots,
  createScreenshotStage,
  DEFAULT_SCREENSHOT_STAGE_AGE_MS,
  pngSize,
  removeScreenshotStage,
  SCREENSHOT_STAGE_PREFIX,
  sweepStaleScreenshotStages,
} from './screenshot-output.mjs';

const DESKTOP = Object.freeze({ width: 2880, height: 1900 });
const NOW = Date.UTC(2026, 11, 11, 12, 0, 0);
const HOUR = 60 * 60_000;

function fakePng(width, height, fill = 0x7f) {
  const bytes = Buffer.alloc(40, fill);
  bytes.writeUInt8(0x89, 0);
  bytes.write('PNG', 1, 'ascii');
  bytes.writeUInt32BE(width, 16);
  bytes.writeUInt32BE(height, 20);
  return bytes;
}

function fixture(t) {
  const root = mkdtempSync(path.join(os.tmpdir(), 'aps-screenshot-output-'));
  const shotsDir = path.join(root, 'screenshots');
  mkdirSync(shotsDir);
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return { root, shotsDir };
}

function targetsFor(shotsDir, names) {
  return names.map((name) => ({
    name,
    label: `docs/screenshots/${name}.png`,
    file: path.join(shotsDir, `${name}.png`),
  }));
}

test('a valid staged set replaces every committed image', (t) => {
  const { shotsDir } = fixture(t);
  const stage = createScreenshotStage({
    shotsDir,
    targets: targetsFor(shotsDir, ['board', 'help']),
  });
  const stagedBytes = new Map(
    stage.targets.map((target) => {
      const bytes = fakePng(DESKTOP.width, DESKTOP.height, target.name.length);
      writeFileSync(target.staged, bytes);
      writeFileSync(target.final, `old ${target.name}`);
      return [target.name, bytes];
    }),
  );

  commitScreenshots({
    stageDir: stage.dir,
    targets: stage.targets,
    validate: (targets) => {
      for (const target of targets) assertPngSize(target, DESKTOP);
    },
  });

  for (const target of stage.targets) {
    assert.deepEqual(readFileSync(target.final), stagedBytes.get(target.name));
  }
  assert.equal(existsSync(path.join(stage.dir, 'previous')), false);
});

test('a size failure replaces no committed image', (t) => {
  const { shotsDir } = fixture(t);
  const stage = createScreenshotStage({
    shotsDir,
    targets: targetsFor(shotsDir, ['board', 'help']),
  });
  for (const target of stage.targets) {
    writeFileSync(target.staged, fakePng(1, 1));
    writeFileSync(target.final, `old ${target.name}`);
  }

  assert.throws(
    () =>
      commitScreenshots({
        stageDir: stage.dir,
        targets: stage.targets,
        validate: (targets) => {
          for (const target of targets) assertPngSize(target, DESKTOP);
        },
      }),
    /has the wrong size/,
  );

  for (const target of stage.targets) {
    assert.equal(readFileSync(target.final, 'utf8'), `old ${target.name}`);
  }
  assert.equal(existsSync(path.join(stage.dir, 'previous')), false);
  assert.equal(pngSize(stage.targets[0].staged).width, 1);
  removeScreenshotStage(stage.dir);
  assert.equal(existsSync(stage.dir), false);
});

test('a publish failure restores every previous image and removes new files', (t) => {
  const { shotsDir } = fixture(t);
  const stage = createScreenshotStage({
    shotsDir,
    targets: targetsFor(shotsDir, ['new-page', 'board', 'help']),
  });
  const originals = new Map();
  for (const target of stage.targets) {
    writeFileSync(target.staged, fakePng(DESKTOP.width, DESKTOP.height, 0x22));
  }
  for (const target of stage.targets.slice(1)) {
    const bytes = `old ${target.name}`;
    writeFileSync(target.final, bytes);
    originals.set(target.name, bytes);
  }

  let renames = 0;
  const failingFs = {
    existsSync,
    mkdirSync,
    renameSync(from, to) {
      renames += 1;
      // Two backups, then publish new-page and board; fail on the third publish.
      if (renames === 5) throw new Error('simulated publish failure');
      renameSync(from, to);
    },
    rmSync,
  };

  assert.throws(
    () =>
      commitScreenshots({
        stageDir: stage.dir,
        targets: stage.targets,
        validate: (targets) => {
          for (const target of targets) assertPngSize(target, DESKTOP);
        },
        fs: failingFs,
      }),
    /simulated publish failure/,
  );

  assert.equal(existsSync(path.join(shotsDir, 'new-page.png')), false);
  for (const [name, bytes] of originals) {
    assert.equal(readFileSync(path.join(shotsDir, `${name}.png`), 'utf8'), bytes);
  }
  assert.equal(existsSync(path.join(stage.dir, 'previous')), false);
  removeScreenshotStage(stage.dir);
  assert.equal(existsSync(stage.dir), false);
});

function makeStage(shotsDir, suffix, ageMs) {
  const dir = path.join(shotsDir, `${SCREENSHOT_STAGE_PREFIX}${suffix}`);
  mkdirSync(dir, { recursive: true });
  const stamp = new Date(NOW - ageMs);
  utimesSync(dir, stamp, stamp);
  return dir;
}

test('the default age gate is one hour', () => {
  assert.equal(DEFAULT_SCREENSHOT_STAGE_AGE_MS, HOUR);
});

test('an old staging directory is removed with its previous backup', (t) => {
  const { shotsDir } = fixture(t);
  const dir = path.join(shotsDir, `${SCREENSHOT_STAGE_PREFIX}abc123`);
  mkdirSync(path.join(dir, 'previous'), { recursive: true });
  writeFileSync(path.join(dir, 'board.png'), fakePng(DESKTOP.width, DESKTOP.height));
  writeFileSync(path.join(dir, 'previous', 'board.png'), 'old');
  const stamp = new Date(NOW - 2 * HOUR);
  utimesSync(dir, stamp, stamp);

  assert.deepEqual(sweepStaleScreenshotStages({ shotsDir, now: () => NOW }), {
    removed: [dir],
    failed: [],
  });
  assert.equal(existsSync(dir), false);
});

test('a young, boundary, or future stage is kept', (t) => {
  const { shotsDir } = fixture(t);
  const young = makeStage(shotsDir, 'young', HOUR - 1);
  const boundary = makeStage(shotsDir, 'boundary', HOUR);
  const future = makeStage(shotsDir, 'future', -HOUR);

  assert.deepEqual(sweepStaleScreenshotStages({ shotsDir, now: () => NOW }), {
    removed: [],
    failed: [],
  });
  for (const dir of [young, boundary, future]) assert.equal(existsSync(dir), true);
});

test('committed images and unrelated hidden entries are never swept', (t) => {
  const { shotsDir } = fixture(t);
  const committed = path.join(shotsDir, 'board.png');
  const notes = path.join(shotsDir, 'notes');
  const prefixedFile = path.join(shotsDir, `${SCREENSHOT_STAGE_PREFIX}file.txt`);
  const link = path.join(shotsDir, `${SCREENSHOT_STAGE_PREFIX}link`);
  writeFileSync(committed, fakePng(DESKTOP.width, DESKTOP.height));
  mkdirSync(notes);
  writeFileSync(prefixedFile, 'not a stage');
  symlinkSync(notes, link);
  const stamp = new Date(NOW - 2 * HOUR);
  for (const entry of [committed, notes, prefixedFile]) utimesSync(entry, stamp, stamp);
  lutimesSync(link, stamp, stamp);

  assert.deepEqual(sweepStaleScreenshotStages({ shotsDir, now: () => NOW }), {
    removed: [],
    failed: [],
  });
  for (const entry of [committed, notes, prefixedFile, link]) assert.equal(existsSync(entry), true);
  assert.equal(lstatSync(link).isSymbolicLink(), true);
});

test('a directory produced by createScreenshotStage is recognized by the sweep', (t) => {
  const { shotsDir } = fixture(t);
  const stage = createScreenshotStage({
    shotsDir,
    targets: targetsFor(shotsDir, ['board']),
  });
  const stamp = new Date(NOW - 2 * HOUR);
  utimesSync(stage.dir, stamp, stamp);

  assert.deepEqual(sweepStaleScreenshotStages({ shotsDir, now: () => NOW }), {
    removed: [stage.dir],
    failed: [],
  });
  assert.equal(existsSync(stage.dir), false);
});

test('a missing screenshots directory is a no-op', (t) => {
  const { root } = fixture(t);

  assert.deepEqual(
    sweepStaleScreenshotStages({ shotsDir: path.join(root, 'missing'), now: () => NOW }),
    { removed: [], failed: [] },
  );
});

test('a removal failure is reported and the sweep continues', (t) => {
  const { shotsDir } = fixture(t);
  const blocked = makeStage(shotsDir, 'blocked', 2 * HOUR);
  const later = makeStage(shotsDir, 'later', 2 * HOUR);
  const logs = [];
  const sweepFs = {
    readdirSync,
    lstatSync,
    rmSync(target, options) {
      if (target === blocked) throw new Error('simulated removal failure');
      return rmSync(target, options);
    },
  };

  const result = sweepStaleScreenshotStages({
    shotsDir,
    now: () => NOW,
    fs: sweepFs,
    log: (message) => logs.push(message),
  });

  assert.deepEqual(result.removed, [later]);
  assert.deepEqual(result.failed, [
    { name: path.basename(blocked), message: 'simulated removal failure' },
  ]);
  assert.equal(existsSync(blocked), true);
  assert.equal(existsSync(later), false);
  assert.equal(logs.length, 1);
  assert.match(logs[0], /could not sweep stale stage/);
});

test('a vanished entry is already gone rather than a failure', (t) => {
  const { shotsDir } = fixture(t);
  const old = makeStage(shotsDir, 'old', 2 * HOUR);
  const sweepFs = {
    readdirSync: () => [`${SCREENSHOT_STAGE_PREFIX}gone`, `${SCREENSHOT_STAGE_PREFIX}old`],
    lstatSync(target) {
      if (target.endsWith(`${SCREENSHOT_STAGE_PREFIX}gone`)) {
        const error = new Error('vanished');
        error.code = 'ENOENT';
        throw error;
      }
      return lstatSync(target);
    },
    rmSync,
  };

  assert.deepEqual(
    sweepStaleScreenshotStages({ shotsDir, now: () => NOW, fs: sweepFs }),
    { removed: [old], failed: [] },
  );
});

test('an unreadable screenshots directory is reported, not thrown', (t) => {
  const { shotsDir } = fixture(t);
  const logs = [];
  const sweepFs = {
    readdirSync() {
      const error = new Error('permission denied');
      error.code = 'EACCES';
      throw error;
    },
  };

  const result = sweepStaleScreenshotStages({
    shotsDir,
    now: () => NOW,
    fs: sweepFs,
    log: (message) => logs.push(message),
  });

  assert.deepEqual(result.removed, []);
  assert.deepEqual(result.failed, [{ name: shotsDir, message: 'permission denied' }]);
  assert.equal(logs.length, 1);
});

test('invalid sweep arguments throw', () => {
  assert.throws(() => sweepStaleScreenshotStages(), TypeError);
  assert.throws(() => sweepStaleScreenshotStages({ shotsDir: '' }), TypeError);
  assert.throws(() => sweepStaleScreenshotStages({ shotsDir: 'docs/screenshots', ageMs: -1 }), TypeError);
  assert.throws(() => sweepStaleScreenshotStages({ shotsDir: 'docs/screenshots', now: 0 }), TypeError);
});
