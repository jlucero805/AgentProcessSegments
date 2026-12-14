import assert from 'node:assert/strict';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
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

function captureFixture(t) {
  const base = mkdtempSync(path.join(os.tmpdir(), 'aps-screenshot-output-guard-'));
  const repo = path.join(base, 'repo');
  const shotsDir = path.join(repo, 'docs', 'screenshots');
  const outside = path.join(base, 'outside');
  mkdirSync(shotsDir, { recursive: true });
  mkdirSync(outside);
  t.after(() => rmSync(base, { recursive: true, force: true }));
  return { base, repo, shotsDir, outside };
}

function assertSymlinkEscapeRejected(call, { outputDir, target }) {
  assert.throws(
    call,
    (error) => {
      assert.ok(error instanceof Error);
      assert.match(error.message, /--output-dir must be outside the repository/);
      assert.ok(error.message.includes(outputDir), error.message);
      assert.ok(error.message.includes(target), error.message);
      return true;
    },
    outputDir,
  );
}

function targetsFor(shotsDir, names) {
  return names.map((name) => ({
    name,
    label: `docs/screenshots/${name}.png`,
    file: path.join(shotsDir, `${name}.png`),
  }));
}

test('verification output dirs are absolute and outside the repository', (t) => {
  const { base, repo, outside } = captureFixture(t);
  const realBase = realpathSync(base);
  const realOutside = realpathSync(outside);
  const existing = path.join(outside, 'existing');
  mkdirSync(existing);

  assert.equal(
    resolveCaptureOutputDir({ root: repo, outputDir: existing }),
    path.join(realOutside, 'existing'),
  );
  assert.equal(
    resolveCaptureOutputDir({ root: repo, outputDir: path.join(outside, 'missing') }),
    path.join(realOutside, 'missing'),
  );
  assert.equal(
    resolveCaptureOutputDir({
      root: repo,
      outputDir: `${outside}${path.sep}nested${path.sep}..${path.sep}missing`,
    }),
    path.join(realOutside, 'missing'),
  );
  assert.equal(
    resolveCaptureOutputDir({
      root: repo,
      outputDir: path.join(base, 'repo-sibling', 'verification'),
    }),
    path.join(realBase, 'repo-sibling', 'verification'),
  );

  for (const outputDir of ['tmp/verification', 'docs/screenshots/run']) {
    assert.throws(
      () => resolveCaptureOutputDir({ root: repo, outputDir }),
      { message: 'screenshots: --output-dir must be an absolute path' },
      outputDir,
    );
  }

  for (const outputDir of [
    repo,
    path.join(repo, 'docs', 'screenshots'),
    path.join(repo, 'docs', 'screenshots', 'run'),
    `${repo}${path.sep}..${path.sep}${path.basename(repo)}${path.sep}docs${path.sep}screenshots`,
    path.join(repo, '..capture'),
  ]) {
    assert.throws(
      () => resolveCaptureOutputDir({ root: repo, outputDir }),
      {
        message:
          'screenshots: --output-dir must be outside the repository so it cannot rewrite the committed images',
      },
      outputDir,
    );
  }

  assert.throws(() => resolveCaptureOutputDir({ root: repo, outputDir: '' }), /outputDir/);
  assert.throws(() => resolveCaptureOutputDir({ root: repo, outputDir: 42 }), /outputDir/);
});

test('symlink output paths cannot resolve into the repository', (t) => {
  const { repo, shotsDir, outside } = captureFixture(t);
  const realShots = realpathSync(shotsDir);
  const link = path.join(outside, 'run');
  symlinkSync(shotsDir, link);

  assertSymlinkEscapeRejected(
    () => resolveCaptureOutputDir({ root: repo, outputDir: link }),
    { outputDir: link, target: realShots },
  );

  const child = path.join(link, 'nested');
  assertSymlinkEscapeRejected(
    () => resolveCaptureOutputDir({ root: repo, outputDir: child }),
    { outputDir: child, target: path.join(realShots, 'nested') },
  );
  assert.equal(existsSync(path.join(shotsDir, 'nested')), false);
});

test('a repository root reached through a symlink is still canonicalized', (t) => {
  const { base, repo, shotsDir } = captureFixture(t);
  const rootLink = path.join(base, 'repo-link');
  symlinkSync(repo, rootLink);
  const outputDir = path.join(repo, 'docs', 'screenshots');

  assertSymlinkEscapeRejected(
    () => resolveCaptureOutputDir({ root: rootLink, outputDir }),
    { outputDir, target: realpathSync(shotsDir) },
  );
});

test('an outside symlink to another outside directory is resolved', (t) => {
  const { repo, outside } = captureFixture(t);
  const target = path.join(outside, 'target');
  mkdirSync(target);
  const link = path.join(outside, 'link');
  symlinkSync(target, link);
  const realTarget = realpathSync(target);

  assert.equal(resolveCaptureOutputDir({ root: repo, outputDir: link }), realTarget);
  assert.equal(
    resolveCaptureOutputDir({ root: repo, outputDir: path.join(link, 'new') }),
    path.join(realTarget, 'new'),
  );
});

test('a dangling output symlink fails closed', (t) => {
  const { repo, shotsDir, outside } = captureFixture(t);
  const link = path.join(outside, 'dangling');
  symlinkSync(path.join(shotsDir, 'missing'), link);

  assert.throws(
    () => resolveCaptureOutputDir({ root: repo, outputDir: link }),
    (error) => {
      assert.ok(error instanceof Error);
      assert.match(error.message, /--output-dir cannot be resolved at/);
      assert.ok(error.message.includes(link), error.message);
      return true;
    },
  );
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
