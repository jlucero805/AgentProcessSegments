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

function listingsByRoot(entriesByRoot) {
  return (root) => {
    const entries = entriesByRoot[root];
    if (entries === undefined) throw new Error(`unexpected scan root: ${root}`);
    return entries;
  };
}

test('parseArgs defaults to a 60-minute dry run', () => {
  assert.deepEqual(parseArgs([]), { apply: false, olderThan: 60, help: false, roots: [] });
});

test('parseArgs accepts the documented flags', () => {
  assert.deepEqual(parseArgs(['--apply']), {
    apply: true,
    olderThan: 60,
    help: false,
    roots: [],
  });
  assert.deepEqual(parseArgs(['--older-than', '5']), {
    apply: false,
    olderThan: 5,
    help: false,
    roots: [],
  });
  assert.deepEqual(parseArgs(['--older-than', '0']), {
    apply: false,
    olderThan: 0,
    help: false,
    roots: [],
  });
  assert.deepEqual(parseArgs(['--root', '/fake-a', '--root', '/fake-b']), {
    apply: false,
    olderThan: 60,
    help: false,
    roots: ['/fake-a', '/fake-b'],
  });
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
  for (const argv of [['--root'], ['--root', ''], ['--root', '   '], ['--root', '--apply']]) {
    assert.throws(
      () => parseArgs(argv),
      (error) => error instanceof UsageError && error.message === '--root needs a directory',
      argv.join(' '),
    );
  }
  assert.throws(
    () => parseArgs(['--older-than=5']),
    (error) => error instanceof UsageError && error.message === 'unknown argument: --older-than=5',
  );
  assert.throws(
    () => parseArgs(['--root=/tmp']),
    (error) => error instanceof UsageError && error.message === 'unknown argument: --root=/tmp',
  );
  assert.throws(
    () => parseArgs(['--nope']),
    (error) => error instanceof UsageError && error.message === 'unknown argument: --nope',
  );
});

test('resolveScanRoots defaults to the temp dir and pinned root parent, deduped', () => {
  assert.deepEqual(
    resolveScanRoots({ tmpdir: '/var/tmp', pinnedRoot: '/tmp/aps-screenshots-demo' }),
    ['/var/tmp', '/tmp'],
  );
  assert.deepEqual(
    resolveScanRoots({ tmpdir: '/tmp', pinnedRoot: '/tmp/aps-screenshots-demo' }),
    ['/tmp'],
  );
  assert.deepEqual(
    resolveScanRoots({ tmpdir: '/tmp/', pinnedRoot: '/tmp/aps-screenshots-demo' }),
    ['/tmp'],
    'normalized duplicates collapse to one root',
  );
  assert.deepEqual(
    resolveScanRoots({
      tmpdir: '/var/tmp/',
      pinnedRoot: '/var/tmp/../../tmp/aps-screenshots-demo',
    }),
    ['/var/tmp', '/tmp'],
  );
});

test('resolveScanRoots lets explicit roots replace the default pair and dedupes them', () => {
  assert.deepEqual(
    resolveScanRoots({
      tmpdir: '/unused-tmp',
      pinnedRoot: '/unused-pinned/aps-screenshots-demo',
      roots: ['/fake-b', '/fake-a/', '/fake-b'],
    }),
    ['/fake-b', '/fake-a'],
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
  assert.match(out.join('\n'), /--root <dir>/);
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

test('main reports a missing --root as a usage error without scanning', () => {
  const out = [];
  const err = [];
  const code = main(['--root'], {
    out: (line) => out.push(line),
    err: (line) => err.push(line),
    readdir: () => {
      throw new Error('main must not scan on a usage error');
    },
  });

  assert.equal(code, 2);
  assert.deepEqual(out, []);
  assert.deepEqual(err, ['clean-test-tmp: --root needs a directory']);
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

test('main defaults to TMPDIR and the pinned fixture parent, deduped when equal', () => {
  const out = [];
  const scanned = [];
  const code = main([], {
    tmpdir: '/tmp/',
    pinnedRoot: '/tmp/aps-screenshots-demo',
    now: () => NOW,
    readdir: (root) => {
      scanned.push(root);
      return [entry('aps-screenshots-demo')];
    },
    stat: statMap({ 'aps-screenshots-demo': OLD }),
    remove: () => {
      throw new Error('a dry run must never remove');
    },
    out: (line) => out.push(line),
    err: () => {},
  });

  assert.equal(code, 0);
  assert.deepEqual(scanned, ['/tmp']);
  assert.deepEqual(out, [
    'would remove 1 temp dir(s) older than 60 min in /tmp',
    '  /tmp/aps-screenshots-demo (90m)',
  ]);
});

test('main scans every default root and names them all in one summary', () => {
  const out = [];
  const removed = [];
  const options = {
    tmpdir: '/var/tmp',
    pinnedRoot: '/tmp/aps-screenshots-demo',
    now: () => NOW,
    readdir: listingsByRoot({
      '/var/tmp': [
        entry('aps-test-AAAAAA'),
        entry('aps-test-FRESH1'),
        entry('keep-me'),
      ],
      '/tmp': [
        entry('aps-screenshots-demo'),
        entry('sbox-test-BBBBBB'),
        entry('aps-screenshots-demo-old'),
      ],
    }),
    stat: statMap({
      'aps-test-AAAAAA': OLD,
      'aps-test-FRESH1': FRESH,
      'keep-me': OLD,
      'aps-screenshots-demo': OLD,
      'sbox-test-BBBBBB': OLD,
      'aps-screenshots-demo-old': OLD,
    }),
    remove: (dir) => removed.push(dir),
    out: (line) => out.push(line),
    err: () => {},
  };

  assert.equal(main(['--older-than', '30'], options), 0);
  assert.deepEqual(out, [
    'would remove 3 temp dir(s) older than 30 min in /var/tmp, /tmp',
    '  /tmp/aps-screenshots-demo (90m)',
    '  /tmp/sbox-test-BBBBBB (90m)',
    '  /var/tmp/aps-test-AAAAAA (90m)',
  ]);
  assert.deepEqual(removed, []);

  out.length = 0;
  assert.equal(main(['--older-than', '30', '--apply'], options), 0);
  assert.deepEqual(out, ['removed 3 temp dir(s) older than 30 min in /var/tmp, /tmp']);
  assert.deepEqual(removed, [
    '/tmp/aps-screenshots-demo',
    '/tmp/sbox-test-BBBBBB',
    '/var/tmp/aps-test-AAAAAA',
  ]);
});

test('main --root replaces the default scan set and dedupes repeated paths', () => {
  const out = [];
  const removed = [];
  const scanned = [];
  const options = {
    tmpdir: '/unused-tmp',
    pinnedRoot: '/unused-pinned/aps-screenshots-demo',
    now: () => NOW,
    readdir: (root) => {
      scanned.push(root);
      return listingsByRoot({
        '/fake-a': [entry('aps-test-AAAAAA')],
        '/fake-b': [entry('sbox-test-BBBBBB')],
      })(root);
    },
    stat: statMap({ 'aps-test-AAAAAA': OLD, 'sbox-test-BBBBBB': OLD }),
    remove: (dir) => removed.push(dir),
    out: (line) => out.push(line),
    err: () => {},
  };

  assert.equal(
    main(['--root', '/fake-b', '--root', '/fake-a/', '--root', '/fake-b', '--older-than', '0'], options),
    0,
  );
  assert.deepEqual(scanned, ['/fake-b', '/fake-a']);
  assert.deepEqual(out, [
    'would remove 2 temp dir(s) older than 0 min in /fake-b, /fake-a',
    '  /fake-a/aps-test-AAAAAA (90m)',
    '  /fake-b/sbox-test-BBBBBB (90m)',
  ]);
  assert.deepEqual(removed, []);

  out.length = 0;
  scanned.length = 0;
  assert.equal(
    main(
      ['--root', '/fake-b', '--root', '/fake-a/', '--older-than', '0', '--apply'],
      options,
    ),
    0,
  );
  assert.deepEqual(scanned, ['/fake-b', '/fake-a']);
  assert.deepEqual(out, ['removed 2 temp dir(s) older than 0 min in /fake-b, /fake-a']);
  assert.deepEqual(removed, ['/fake-a/aps-test-AAAAAA', '/fake-b/sbox-test-BBBBBB']);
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
