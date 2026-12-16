// Offline guard for scripts/clean-test-tmp.mjs. Most cases inject the directory
// listing, clock, lstat, and removal; the reclaim integration cases use a
// throwaway `testTmpDir` parent, never the real pinned `/tmp` path.
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  DEFAULT_OLDER_THAN_MINUTES,
  MKDTEMP_NAME,
  PINNED_FIXTURE_NAME,
  UsageError,
  isReclaimableName,
  main,
  parseArgs,
  selectCandidates,
} from './clean-test-tmp.mjs';
import {
  describeFixtureRootReason,
  fixtureMarkerPayload,
  SCREENSHOT_FIXTURE_MARKER_NAME,
  SCREENSHOT_FIXTURE_ROOT,
} from './e2e/screenshot-fixtures.mjs';
import { testTmpDir } from './test-tmp.mjs';

const modulePath = fileURLToPath(new URL('./clean-test-tmp.mjs', import.meta.url));
const MINUTE = 60_000;
const NOW = 1_700_000_000_000;
const CUTOFF = NOW - DEFAULT_OLDER_THAN_MINUTES * MINUTE;
const OLD = NOW - 90 * MINUTE;
const FRESH = NOW - 10 * MINUTE;

/** A `Dirent`-shaped entry; a symlink reports `isDirectory() === false`. */
function entry(name, { directory = true } = {}) {
  return { name, isDirectory: () => directory };
}

function statMap(times) {
  return (dir) => {
    const mtimeMs = times[path.basename(dir)];
    if (mtimeMs === undefined) throw new Error(`ENOENT: ${dir}`);
    return { mtimeMs };
  };
}

function inspectVerdict(verdict) {
  return () => verdict;
}

const OWNED = { ok: true, state: 'owned' };
const EMPTY = { ok: true, state: 'empty' };

test('parseArgs defaults to a 60-minute dry run', () => {
  assert.deepEqual(parseArgs([]), { apply: false, olderThan: 60, help: false });
});

test('parseArgs accepts the documented flags', () => {
  assert.deepEqual(parseArgs(['--apply']), { apply: true, olderThan: 60, help: false });
  assert.deepEqual(parseArgs(['--older-than', '5']), { apply: false, olderThan: 5, help: false });
  assert.deepEqual(parseArgs(['--older-than', '0']), { apply: false, olderThan: 0, help: false });
  assert.equal(parseArgs(['-h']).help, true);
  assert.equal(parseArgs(['--help']).help, true);
  assert.equal(parseArgs(['--apply', '--apply']).apply, true, 'a repeated flag is harmless');
});

test('parseArgs reports a bad age or an unknown flag as a usage error', () => {
  for (const argv of [['--older-than'], ['--older-than', '-1'], ['--older-than', 'soon']]) {
    assert.throws(
      () => parseArgs(argv),
      (error) =>
        error instanceof UsageError &&
        error.message === '--older-than needs a non-negative number of minutes',
      argv.join(' '),
    );
  }
  assert.throws(
    () => parseArgs(['--older-than=5']),
    (error) => error instanceof UsageError && error.message === 'unknown argument: --older-than=5',
  );
  assert.throws(
    () => parseArgs(['--nope']),
    (error) => error instanceof UsageError && error.message === 'unknown argument: --nope',
  );
});

test('the mkdtemp matcher is unchanged and the pinned root needs its own allowance', () => {
  assert.equal(MKDTEMP_NAME.source, '^(?:aps|sbox)-[a-z0-9][a-z0-9-]*-[A-Za-z0-9]{6}$');
  assert.equal(PINNED_FIXTURE_NAME, path.basename(SCREENSHOT_FIXTURE_ROOT));
  assert.equal(PINNED_FIXTURE_NAME, 'aps-screenshots-demo');
  assert.equal(
    MKDTEMP_NAME.test(PINNED_FIXTURE_NAME),
    false,
    'the pinned root must not be reachable through the mkdtemp pattern',
  );
});

test('isReclaimableName accepts mkdtemp names plus the exact pinned root', () => {
  for (const name of [
    'aps-test-AAAAAA',
    'sbox-test-BBBBBB',
    'aps-web-stress-AbC123',
    'aps-screenshots-demo',
  ]) {
    assert.equal(isReclaimableName(name), true, name);
  }
  for (const name of [
    'keep-me',
    'target',
    'aps-demo',
    'screenshots-demo',
    'aps-screenshots-DEMO',
    'aps-screenshots-demo-old',
    'aps-screenshots-demo.lock',
    'aps-screenshots-demo2',
  ]) {
    assert.equal(isReclaimableName(name), false, name);
  }
});

test('selectCandidates applies the age gate, the directory rule, and a stable order', () => {
  const selected = selectCandidates({
    root: '/fake-tmp',
    cutoff: CUTOFF,
    now: NOW,
    stat: statMap({
      'aps-test-AAAAAA': OLD,
      'aps-screenshots-demo': OLD,
      'keep-me': OLD,
      'aps-test-CCCCCC': OLD,
      'aps-web-stress-AbC123': FRESH,
    }),
    inspect: inspectVerdict(OWNED),
    entries: [
      entry('aps-test-AAAAAA'),
      entry('aps-screenshots-demo'),
      entry('sbox-test-BBBBBB'),
      entry('keep-me'),
      entry('aps-test-CCCCCC', { directory: false }),
      entry('aps-web-stress-AbC123'),
    ],
  });

  assert.deepEqual(selected, {
    candidates: [
      { dir: '/fake-tmp/aps-screenshots-demo', ageMinutes: 90, pinned: true },
      { dir: '/fake-tmp/aps-test-AAAAAA', ageMinutes: 90 },
    ],
    skipped: [],
  });
});

test('the pinned root obeys the same age gate as every mkdtemp name', () => {
  const selected = selectCandidates({
    root: '/fake-tmp',
    cutoff: CUTOFF,
    now: NOW,
    stat: statMap({ 'aps-screenshots-demo': FRESH }),
    inspect: () => {
      throw new Error('a fresh pinned root must not be inspected for reclaim');
    },
    entries: [entry('aps-screenshots-demo')],
  });

  assert.deepEqual(selected, { candidates: [], skipped: [] });
});

test('a directory that vanishes between readdir and lstat is skipped', () => {
  const selected = selectCandidates({
    root: '/fake-tmp',
    cutoff: CUTOFF,
    now: NOW,
    stat: () => {
      throw new Error('ENOENT');
    },
    entries: [entry('aps-test-AAAAAA')],
  });

  assert.deepEqual(selected, { candidates: [], skipped: [] });
});

test('main prints usage and exits 0 for --help', () => {
  const out = [];
  const code = main(['--help'], { out: (line) => out.push(line), err: () => {} });

  assert.equal(code, 0);
  assert.match(out.join('\n'), /^Usage: node scripts\/clean-test-tmp\.mjs/);
  assert.match(out.join('\n'), /aps-screenshots-demo/);
});

test('main reports a usage error on stderr and exits 2', () => {
  const out = [];
  const err = [];
  const code = main(['--nope'], {
    out: (line) => out.push(line),
    err: (line) => err.push(line),
    readdir: () => {
      throw new Error('main must not scan on a usage error');
    },
  });

  assert.equal(code, 2);
  assert.deepEqual(out, []);
  assert.deepEqual(err, ['clean-test-tmp: unknown argument: --nope']);
});

test('main dry-runs without statting or removing anything', () => {
  const out = [];
  const code = main([], {
    root: '/fake-tmp',
    now: () => NOW,
    readdir: () => [],
    stat: () => {
      throw new Error('main must not stat an empty listing');
    },
    remove: () => {
      throw new Error('a dry run must never remove');
    },
    out: (line) => out.push(line),
    err: () => {},
  });

  assert.equal(code, 0);
  assert.deepEqual(out, [
    'would remove 0 temp dir(s) older than 60 min in /fake-tmp',
    'nothing to prune',
  ]);
});

test('main lists an aged marked pinned root and removes it only with --apply', () => {
  const out = [];
  const removed = [];
  const options = {
    root: '/fake-tmp',
    now: () => NOW,
    readdir: () => [entry('aps-screenshots-demo')],
    stat: statMap({ 'aps-screenshots-demo': OLD }),
    inspect: inspectVerdict(OWNED),
    remove: (dir) => removed.push(dir),
    out: (line) => out.push(line),
    err: () => {},
  };

  assert.equal(main(['--older-than', '30'], options), 0);
  assert.deepEqual(out, [
    'would remove 1 temp dir(s) older than 30 min in /fake-tmp',
    '  /fake-tmp/aps-screenshots-demo (90m)',
  ]);
  assert.deepEqual(removed, []);

  out.length = 0;
  assert.equal(main(['--older-than', '30', '--apply'], options), 0);
  assert.deepEqual(out, ['removed 1 temp dir(s) older than 30 min in /fake-tmp']);
  assert.deepEqual(removed, ['/fake-tmp/aps-screenshots-demo']);
});

test('selectCandidates reclaims an empty pinned root and skips unsafe ones', () => {
  const base = {
    root: '/fake-tmp',
    cutoff: CUTOFF,
    now: NOW,
    stat: statMap({ 'aps-screenshots-demo': OLD }),
    entries: [entry('aps-screenshots-demo')],
  };

  assert.deepEqual(selectCandidates({ ...base, inspect: inspectVerdict(EMPTY) }), {
    candidates: [{ dir: '/fake-tmp/aps-screenshots-demo', ageMinutes: 90, pinned: true }],
    skipped: [],
  });

  for (const verdict of [
    { ok: false, state: 'refused', reason: 'unowned' },
    { ok: false, state: 'refused', reason: 'invalid-marker' },
    { ok: false, state: 'refused', reason: 'symlink-root' },
    { ok: false, state: 'refused', reason: 'not-directory' },
  ]) {
    assert.deepEqual(selectCandidates({ ...base, inspect: inspectVerdict(verdict) }), {
      candidates: [],
      skipped: [
        {
          dir: '/fake-tmp/aps-screenshots-demo',
          reason: describeFixtureRootReason(verdict),
        },
      ],
    }, verdict.reason);
  }
});

test('a non-directory pinned entry is inspected and reported instead of silently ignored', () => {
  const selected = selectCandidates({
    root: '/fake-tmp',
    cutoff: CUTOFF,
    now: NOW,
    stat: statMap({ 'aps-screenshots-demo': OLD }),
    inspect: inspectVerdict({ ok: false, state: 'refused', reason: 'symlink-root' }),
    entries: [entry('aps-screenshots-demo', { directory: false })],
  });

  assert.deepEqual(selected.candidates, []);
  assert.equal(selected.skipped.length, 1);
  assert.match(selected.skipped[0].reason, /symlink/);
});

test('main dry-run excludes and reports an unowned pinned root', () => {
  const out = [];
  const removed = [];
  const verdict = { ok: false, state: 'refused', reason: 'unowned' };
  const code = main([], {
    root: '/fake-tmp',
    now: () => NOW,
    readdir: () => [entry('aps-screenshots-demo')],
    stat: statMap({ 'aps-screenshots-demo': OLD }),
    inspect: inspectVerdict(verdict),
    remove: (dir) => removed.push(dir),
    out: (line) => out.push(line),
    err: () => {},
  });

  assert.equal(code, 0);
  assert.deepEqual(out, [
    'would remove 0 temp dir(s) older than 60 min in /fake-tmp',
    'nothing to prune',
    `skipped /fake-tmp/aps-screenshots-demo: ${describeFixtureRootReason(verdict)}`,
  ]);
  assert.deepEqual(removed, []);
});

test('main --apply never removes an unowned, malformed, or symlinked pinned root', () => {
  for (const verdict of [
    { ok: false, state: 'refused', reason: 'unowned' },
    { ok: false, state: 'refused', reason: 'invalid-marker' },
    { ok: false, state: 'refused', reason: 'symlink-root' },
  ]) {
    const out = [];
    const removed = [];
    const code = main(['--apply'], {
      root: '/fake-tmp',
      now: () => NOW,
      readdir: () => [entry('aps-screenshots-demo')],
      stat: statMap({ 'aps-screenshots-demo': OLD }),
      inspect: inspectVerdict(verdict),
      remove: (dir) => removed.push(dir),
      out: (line) => out.push(line),
      err: () => {},
    });

    assert.equal(code, 0, verdict.reason);
    assert.deepEqual(removed, [], verdict.reason);
    assert.match(out[0], /^removed 0 temp dir/);
    assert.equal(
      out[1],
      `skipped /fake-tmp/aps-screenshots-demo: ${describeFixtureRootReason(verdict)}`,
    );
  }
});

test('main rechecks a pinned root immediately before removal', () => {
  const out = [];
  const removed = [];
  const verdicts = [OWNED, { ok: false, state: 'refused', reason: 'unowned' }];
  const code = main(['--apply'], {
    root: '/fake-tmp',
    now: () => NOW,
    readdir: () => [entry('aps-screenshots-demo')],
    stat: statMap({ 'aps-screenshots-demo': OLD }),
    inspect: () => verdicts.shift() ?? verdicts.at(-1),
    remove: (dir) => removed.push(dir),
    out: (line) => out.push(line),
    err: () => {},
  });

  assert.equal(code, 0);
  assert.deepEqual(removed, [], 'the root changed after selection and must be left alone');
  assert.match(out[0], /^removed 0 temp dir/);
  assert.match(out[1], /aps-screenshots-demo: .*no valid ownership marker/);
});

test('importing the module never runs the sweep', () => {
  const source = readFileSync(modulePath, 'utf8');

  assert.match(source, /const invokedDirectly =[\s\S]*?import\.meta\.url;/);
  assert.match(source, /if \(invokedDirectly\) \{\s*process\.exitCode = main\(process\.argv\.slice\(2\)\);/);
  assert.equal(
    (source.match(/\bmain\(process\.argv\.slice\(2\)\)/g) ?? []).length,
    1,
    'the entry point must be the only top-level main call',
  );
});

test('main reclaims real marker-owned and empty pinned roots under a throwaway parent', (t) => {
  for (const kind of ['owned', 'empty']) {
    const base = testTmpDir('aps-clean-fixture-');
    t.after(() => rmSync(base, { recursive: true, force: true }));
    const release = path.join(base, 'aps-screenshots-demo');
    mkdirSync(release);
    if (kind === 'owned') {
      writeFileSync(path.join(release, SCREENSHOT_FIXTURE_MARKER_NAME), fixtureMarkerPayload());
    }
    const old = new Date(NOW - 90 * MINUTE);
    utimesSync(release, old, old);

    const out = [];
    const code = main(['--apply'], {
      root: base,
      now: () => NOW,
      out: (line) => out.push(line),
      err: () => {},
    });

    assert.equal(code, 0, kind);
    assert.equal(existsSync(release), false, kind);
    assert.match(out[0], /^removed 1 temp dir/);
  }
});

test('main leaves a real unowned pinned root and its contents in place', (t) => {
  const base = testTmpDir('aps-clean-fixture-');
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const stray = path.join(base, 'aps-screenshots-demo');
  mkdirSync(stray);
  writeFileSync(path.join(stray, 'notes.txt'), 'not a fixture');
  const old = new Date(NOW - 90 * MINUTE);
  utimesSync(stray, old, old);

  const out = [];
  const code = main(['--apply'], {
    root: base,
    now: () => NOW,
    out: (line) => out.push(line),
    err: () => {},
  });

  assert.equal(code, 0);
  assert.equal(readFileSync(path.join(stray, 'notes.txt'), 'utf8'), 'not a fixture');
  assert.equal(existsSync(path.join(stray, SCREENSHOT_FIXTURE_MARKER_NAME)), false);
  assert.match(out[0], /^removed 0 temp dir/);
  assert.match(out[1], /^skipped .*aps-screenshots-demo: .*no valid ownership marker/);
});
