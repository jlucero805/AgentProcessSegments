// Offline guard for scripts/clean-test-tmp.mjs. Every case injects the directory
// listing, clock, lstat, and removal, so no test scans or deletes a real temp
// directory. The only filesystem contact is reading this script's own source.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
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
  resolveScanRoots,
  selectCandidates,
} from './clean-test-tmp.mjs';
import { SCREENSHOT_FIXTURE_ROOT } from './e2e/screenshot-fixtures.mjs';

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

function statByDir(times) {
  return (dir) => {
    const mtimeMs = times[dir];
    if (mtimeMs === undefined) throw new Error(`ENOENT: ${dir}`);
    return { mtimeMs };
  };
}

function readdirMap(listings) {
  return (dir) => {
    if (!(dir in listings)) throw new Error(`ENOENT: ${dir}`);
    return listings[dir];
  };
}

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
  const candidates = selectCandidates({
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
    entries: [
      entry('aps-test-AAAAAA'),
      entry('aps-screenshots-demo'),
      entry('sbox-test-BBBBBB'),
      entry('keep-me'),
      entry('aps-test-CCCCCC', { directory: false }),
      entry('aps-web-stress-AbC123'),
    ],
  });

  assert.deepEqual(candidates, [
    { dir: '/fake-tmp/aps-screenshots-demo', ageMinutes: 90 },
    { dir: '/fake-tmp/aps-test-AAAAAA', ageMinutes: 90 },
  ]);
});

test('the pinned root obeys the same age gate as every mkdtemp name', () => {
  const candidates = selectCandidates({
    root: '/fake-tmp',
    cutoff: CUTOFF,
    now: NOW,
    stat: statMap({ 'aps-screenshots-demo': FRESH }),
    entries: [entry('aps-screenshots-demo')],
  });

  assert.deepEqual(candidates, [], 'a live capture must never lose its fixture root');
});

test('a directory that vanishes between readdir and lstat is skipped', () => {
  const candidates = selectCandidates({
    root: '/fake-tmp',
    cutoff: CUTOFF,
    now: NOW,
    stat: () => {
      throw new Error('ENOENT');
    },
    entries: [entry('aps-test-AAAAAA')],
  });

  assert.deepEqual(candidates, []);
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

test('main lists an aged pinned root and removes it only with --apply', () => {
  const out = [];
  const removed = [];
  const options = {
    root: '/fake-tmp',
    now: () => NOW,
    readdir: () => [entry('aps-screenshots-demo')],
    stat: statMap({ 'aps-screenshots-demo': OLD }),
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

test('resolveScanRoots adds deduplicated external fallbacks for a checkout-local root', () => {
  const root = '/work/repo/.tmp';
  const scan = resolveScanRoots({
    root,
    repoRoot: '/work/repo',
    fallbacks: ['/tmp', '/var/tmp', '/work', '/work/repo/fallback', '/tmp/../tmp'],
    canonicalize: (target) => path.resolve(target),
  });

  assert.deepEqual(scan, {
    checkoutLocal: true,
    repoRoot: '/work/repo',
    root,
    fallbackRoots: ['/tmp', '/var/tmp', '/work'],
    roots: [root, '/tmp', '/var/tmp', '/work'],
  });
});

test('resolveScanRoots canonicalizes links and drops fallbacks that resolve into the checkout', () => {
  const links = new Map([
    ['/work/repo/.tmp-link', '/work/repo/.tmp'],
    ['/tmp', '/private/tmp'],
    ['/private/tmp', '/private/tmp'],
    ['/tmp/repo-link', '/work/repo/linked'],
  ]);
  const canonicalize = (target) => links.get(path.resolve(target)) ?? path.resolve(target);
  const scan = resolveScanRoots({
    root: '/work/repo/.tmp-link',
    repoRoot: '/work/repo',
    fallbacks: ['/tmp', '/private/tmp', '/tmp/repo-link', '/var/tmp'],
    canonicalize,
  });

  assert.deepEqual(scan, {
    checkoutLocal: true,
    repoRoot: '/work/repo',
    root: '/work/repo/.tmp-link',
    fallbackRoots: ['/private/tmp', '/var/tmp'],
    roots: ['/work/repo/.tmp-link', '/private/tmp', '/var/tmp'],
  });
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

test('checkout-local sweeps report, age-gate, and remove fallback roots', () => {
  const root = '/work/repo/.tmp';
  const externalA = '/external-a';
  const externalB = '/external-b';
  const localCandidate = path.join(root, 'aps-test-LOCAL1');
  const fallbackCandidate = path.join(externalA, 'sbox-tests-OLD001');
  const reads = [];
  const out = [];
  const err = [];
  const removed = [];
  const listings = {
    [root]: [entry('aps-test-LOCAL1')],
    [externalA]: [entry('sbox-tests-OLD001')],
    [externalB]: [
      entry('aps-web-tests-FRESH1'),
      entry('keep-me'),
      entry('sbox-test-FILE01', { directory: false }),
      entry('aps-test-LINK01', { directory: false }),
    ],
  };
  const options = {
    root,
    repoRoot: '/work/repo',
    fallbacks: [externalA, externalB, '/work/repo/inside'],
    now: () => NOW,
    readdir: (dir) => {
      reads.push(dir);
      return readdirMap(listings)(dir);
    },
    stat: statByDir({
      [localCandidate]: OLD,
      [fallbackCandidate]: OLD,
      [path.join(externalB, 'aps-web-tests-FRESH1')]: FRESH,
      [path.join(externalB, 'keep-me')]: OLD,
      [path.join(externalB, 'sbox-test-FILE01')]: OLD,
      [path.join(externalB, 'aps-test-LINK01')]: OLD,
    }),
    remove: (dir) => removed.push(dir),
    out: (line) => out.push(line),
    err: (line) => err.push(line),
  };

  assert.equal(main(['--older-than', '30'], options), 0);
  const dryRun = out.join('\n');
  assert.match(dryRun, new RegExp(`TMPDIR ${root} is inside checkout /work/repo`));
  assert.match(dryRun, new RegExp(`external fallback bases: ${externalA}, ${externalB}`));
  assert.match(dryRun, /hint: set TMPDIR to a directory outside \/work\/repo/);
  assert.ok(out.includes(`would remove 1 temp dir(s) older than 30 min in ${root}`));
  assert.ok(out.includes(`  ${localCandidate} (90m)`));
  assert.ok(out.includes(`would remove 1 temp dir(s) older than 30 min in ${externalA}`));
  assert.ok(out.includes(`  ${fallbackCandidate} (90m)`));
  assert.ok(out.includes(`would remove 0 temp dir(s) older than 30 min in ${externalB}`));
  assert.doesNotMatch(dryRun, /FRESH1|keep-me|FILE01|LINK01|\/work\/repo\/inside/);
  assert.deepEqual(reads, [root, externalA, externalB]);
  assert.deepEqual(removed, []);
  assert.deepEqual(err, []);

  out.length = 0;
  reads.length = 0;
  assert.equal(main(['--older-than', '30', '--apply'], options), 0);
  assert.deepEqual(removed, [localCandidate, fallbackCandidate]);
  assert.deepEqual(reads, [root, externalA, externalB]);
  assert.ok(out.includes(`removed 1 temp dir(s) older than 30 min in ${root}`));
  assert.ok(out.includes(`removed 1 temp dir(s) older than 30 min in ${externalA}`));
  assert.ok(out.includes(`removed 0 temp dir(s) older than 30 min in ${externalB}`));
  assert.match(out.join('\n'), /hint: set TMPDIR/);

  out.length = 0;
  removed.length = 0;
  assert.equal(main(['--older-than', '120'], options), 0);
  const stillFresh = out.join('\n');
  assert.doesNotMatch(stillFresh, /LOCAL1|OLD001/);
  assert.match(stillFresh, /^nothing to prune$/m);
  assert.deepEqual(removed, []);
});

test('a missing or unreadable fallback is skipped without aborting other roots', () => {
  const root = '/work/repo/.tmp';
  const external = '/external-a';
  const out = [];
  const err = [];

  const code = main(['--older-than', '30'], {
    root,
    repoRoot: '/work/repo',
    fallbacks: ['/missing', external],
    now: () => NOW,
    readdir: readdirMap({
      [root]: [],
      [external]: [entry('sbox-tests-OLD001')],
    }),
    stat: statByDir({ [path.join(external, 'sbox-tests-OLD001')]: OLD }),
    remove: () => {
      throw new Error('dry run must not remove');
    },
    out: (line) => out.push(line),
    err: (line) => err.push(line),
  });

  assert.equal(code, 0);
  assert.ok(
    err.some((line) => line.startsWith('clean-test-tmp: skipping unreadable fallback /missing:')),
  );
  assert.ok(out.includes(`  ${path.join(external, 'sbox-tests-OLD001')} (90m)`));
});

test('non-checkout-local main ignores fallback inputs and keeps its output unchanged', () => {
  const root = '/outside-tmp';
  const reads = [];
  const out = [];
  const removed = [];

  const code = main([], {
    root,
    repoRoot: '/work/repo',
    fallbacks: ['/external-a'],
    now: () => NOW,
    readdir: (dir) => {
      reads.push(dir);
      return dir === root ? [entry('aps-test-AAAAAA')] : [entry('sbox-tests-SHOULD')];
    },
    stat: statMap({ 'aps-test-AAAAAA': OLD, 'sbox-tests-SHOULD': OLD }),
    remove: (dir) => removed.push(dir),
    out: (line) => out.push(line),
    err: () => {},
  });

  assert.equal(code, 0);
  assert.deepEqual(reads, [root]);
  assert.deepEqual(removed, []);
  assert.deepEqual(out, [
    'would remove 1 temp dir(s) older than 60 min in /outside-tmp',
    '  /outside-tmp/aps-test-AAAAAA (90m)',
  ]);
  assert.doesNotMatch(out.join('\n'), /hint:|fallback/);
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
