import assert from 'node:assert/strict';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  assertPngSize,
  commitScreenshots,
  createScreenshotStage,
  pngSize,
  removeScreenshotStage,
} from './screenshot-output.mjs';

const DESKTOP = Object.freeze({ width: 2880, height: 1900 });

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
