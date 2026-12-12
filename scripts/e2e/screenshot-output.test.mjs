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
  compareScreenshotHashes,
  createScreenshotStage,
  describeScreenshotHashReport,
  pngSize,
  removeScreenshotStage,
  resolveCaptureOutputDir,
  screenshotHashProblems,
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

test('verification output dirs are absolute and outside the repository', () => {
  const root = '/repo';

  assert.equal(
    resolveCaptureOutputDir({ root, outputDir: '/tmp/aps-screenshot-verification' }),
    '/tmp/aps-screenshot-verification',
  );
  assert.equal(
    resolveCaptureOutputDir({ root, outputDir: '/tmp/aps/../aps-screenshot-verification' }),
    '/tmp/aps-screenshot-verification',
  );
  assert.equal(
    resolveCaptureOutputDir({ root, outputDir: '/repo-sibling/verification' }),
    '/repo-sibling/verification',
  );

  for (const outputDir of [
    'tmp/verification',
    'docs/screenshots/run',
    '/repo',
    '/repo/docs/screenshots',
    '/repo/docs/screenshots/run',
    '/repo/../repo/docs/screenshots',
  ]) {
    assert.throws(
      () => resolveCaptureOutputDir({ root, outputDir }),
      /absolute path|outside the repository/,
      outputDir,
    );
  }

  assert.throws(() => resolveCaptureOutputDir({ root, outputDir: '' }), /outputDir/);
  assert.throws(() => resolveCaptureOutputDir({ root, outputDir: 42 }), /outputDir/);
});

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

test('hash comparison reports unchanged, changed, and new captures', (t) => {
  const { shotsDir } = fixture(t);
  const stage = createScreenshotStage({
    shotsDir,
    targets: targetsFor(shotsDir, ['board', 'master', 'help']),
  });
  const stagedBytes = new Map(
    stage.targets.map((target, index) => {
      const bytes = fakePng(DESKTOP.width, DESKTOP.height, index + 1);
      writeFileSync(target.staged, bytes);
      return [target.name, bytes];
    }),
  );
  writeFileSync(stage.targets[0].final, stagedBytes.get('board'));
  writeFileSync(stage.targets[1].final, fakePng(DESKTOP.width, DESKTOP.height, 0xee));

  const comparisons = compareScreenshotHashes({ targets: stage.targets });

  assert.deepEqual(
    comparisons.map(({ name, label, status }) => ({ name, label, status })),
    [
      { name: 'board', label: 'docs/screenshots/board.png', status: 'unchanged' },
      { name: 'master', label: 'docs/screenshots/master.png', status: 'changed' },
      { name: 'help', label: 'docs/screenshots/help.png', status: 'new' },
    ],
  );
  for (const comparison of comparisons) {
    assert.match(comparison.staged, /^[a-f0-9]{64}$/);
  }
  assert.equal(comparisons[2].committed, null);
});

test('hash report names every image and explains changed bytes', () => {
  const comparisons = [
    { label: 'docs/screenshots/board.png', status: 'unchanged' },
    { label: 'docs/screenshots/master.png', status: 'changed' },
    { label: 'docs/screenshots/help.png', status: 'new' },
  ];

  const lines = describeScreenshotHashReport(comparisons);
  const text = lines.join('\n');
  assert.match(text, /capture hash report/);
  assert.match(text, /board\.png: unchanged/);
  assert.match(text, /master\.png: changed/);
  assert.match(text, /help\.png: new/);
  assert.match(text, /2 of 3 captures differ from the committed bytes/);
  assert.match(text, /--check-unchanged/);
});

test('hash report says every image matches when all are unchanged', () => {
  const lines = describeScreenshotHashReport([
    { label: 'docs/screenshots/board.png', status: 'unchanged' },
  ]);

  assert.match(lines.join('\n'), /all 1 captures match the committed bytes/);
  assert.doesNotMatch(lines.join('\n'), /differ from the committed bytes/);
});

test('check-mode problems list only changed or new captures', () => {
  const problems = screenshotHashProblems([
    { label: 'docs/screenshots/board.png', status: 'unchanged' },
    { label: 'docs/screenshots/master.png', status: 'changed' },
    { label: 'docs/screenshots/help.png', status: 'new' },
  ]);

  assert.deepEqual(problems, [
    'docs/screenshots/master.png: changed',
    'docs/screenshots/help.png: new',
  ]);
});
