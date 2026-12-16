// Offline guard for scripts/clean-test-tmp.mjs. Every case injects the directory
// listing, clock, lstat, and removal, so no test scans or deletes a real temp
// directory. The only filesystem contact is reading this script's own source.
import assert from 'node:assert/strict';
import {
  existsSync,
  readFileSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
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
import { SCREENSHOT_FIXTURE_ROOT } from './e2e/screenshot-fixtures.mjs';
import {
  acquireScreenshotLock,
  readScreenshotLockStatus,
  releaseScreenshotLock,
} from './e2e/screenshot-lock.mjs';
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
    return { mtimeMs, isDirectory: () => true };
  };
}

const LOCK_PATH = '/fake-tmp/aps-screenshots-demo.lock';
const HOLDER = {
  tool: 'scripts/screenshots.mjs',
  pid: 4321,
  host: 'ci-2',
  startedAt: '2026-12-14T08:30:00.000Z',
};
const LOCK_TOKEN = {
  lockPath: LOCK_PATH,
  pid: 1234,
  host: 'ci-2',
  startedAt: '2026-12-16T02:00:00.000Z',
};

function lockOptions(overrides = {}) {
  return {
    lockPath: LOCK_PATH,
    readLock: () => ({ state: 'absent', lockPath: LOCK_PATH }),
    acquireLock: () => ({ ok: true, lock: LOCK_TOKEN }),
    releaseLock: () => true,
    ...overrides,
  };
}

function liveStatus(overrides = {}) {
  return {
    state: 'live',
    lockPath: LOCK_PATH,
    holder: HOLDER,
    ageMs: 41_000,
    ...overrides,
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
  const events = [];
  const options = {
    root: '/fake-tmp',
    now: () => NOW,
    readdir: () => [entry('aps-screenshots-demo')],
    stat: statMap({ 'aps-screenshots-demo': OLD }),
    remove: (dir) => {
      events.push('remove');
      removed.push(dir);
    },
    ...lockOptions({
      readLock: () => {
        events.push('status');
        return { state: 'absent', lockPath: LOCK_PATH };
      },
      acquireLock: () => {
        events.push('acquire');
        return { ok: true, lock: LOCK_TOKEN };
      },
      releaseLock: () => {
        events.push('release');
        return true;
      },
    }),
    out: (line) => out.push(line),
    err: () => {},
  };

  assert.equal(main(['--older-than', '30'], options), 0);
  assert.deepEqual(out, [
    'would remove 1 temp dir(s) older than 30 min in /fake-tmp',
    '  /fake-tmp/aps-screenshots-demo (90m)',
  ]);
  assert.deepEqual(removed, []);
  assert.deepEqual(events, ['status']);

  out.length = 0;
  events.length = 0;
  assert.equal(main(['--older-than', '30', '--apply'], options), 0);
  assert.deepEqual(out, ['removed 1 temp dir(s) older than 30 min in /fake-tmp']);
  assert.deepEqual(removed, ['/fake-tmp/aps-screenshots-demo']);
  assert.deepEqual(events, ['acquire', 'remove', 'release']);
});

test('main dry-run skips a live-locked pinned root without mutating anything', () => {
  const out = [];
  const options = {
    root: '/fake-tmp',
    now: () => NOW,
    readdir: () => [entry('aps-screenshots-demo'), entry('aps-test-AAAAAA')],
    stat: statMap({ 'aps-screenshots-demo': OLD, 'aps-test-AAAAAA': OLD }),
    remove: () => {
      throw new Error('dry run must not remove');
    },
    ...lockOptions({
      readLock: () => liveStatus(),
      acquireLock: () => {
        throw new Error('dry run must not acquire');
      },
      releaseLock: () => {
        throw new Error('dry run must not release');
      },
    }),
    out: (line) => out.push(line),
    err: () => {},
  };

  assert.equal(main([], options), 0);
  assert.deepEqual(out.slice(0, 2), [
    'would remove 1 temp dir(s) older than 60 min in /fake-tmp',
    '  /fake-tmp/aps-test-AAAAAA (90m)',
  ]);
  assert.match(
    out[2],
    /^skipped \/fake-tmp\/aps-screenshots-demo: screenshot capture holds .*aps-screenshots-demo\.lock \(pid 4321 on host ci-2, started .*\(41s ago\)\); wait for it to finish$/,
  );
});

test('main dry-run skips a pinned root when lock status cannot be read', () => {
  const out = [];
  const options = {
    root: '/fake-tmp',
    now: () => NOW,
    readdir: () => [entry('aps-screenshots-demo')],
    stat: statMap({ 'aps-screenshots-demo': OLD }),
    remove: () => {
      throw new Error('dry run must not remove');
    },
    ...lockOptions({
      readLock: () => ({
        state: 'unknown',
        lockPath: LOCK_PATH,
        error: { code: 'EACCES', message: 'permission denied' },
      }),
      acquireLock: () => {
        throw new Error('dry run must not acquire');
      },
    }),
    out: (line) => out.push(line),
    err: () => {},
  };

  assert.equal(main([], options), 0);
  assert.deepEqual(out, [
    'would remove 0 temp dir(s) older than 60 min in /fake-tmp',
    'nothing to prune',
    `skipped /fake-tmp/aps-screenshots-demo: cannot read the screenshot capture lock ${LOCK_PATH}: permission denied`,
  ]);
});

test('main dry-run lists a stale-locked pinned root without touching the lock', () => {
  const out = [];
  const options = {
    root: '/fake-tmp',
    now: () => NOW,
    readdir: () => [entry('aps-screenshots-demo')],
    stat: statMap({ 'aps-screenshots-demo': OLD }),
    remove: () => {
      throw new Error('dry run must not remove');
    },
    ...lockOptions({
      readLock: () => ({ state: 'stale', lockPath: LOCK_PATH, holder: HOLDER, ageMs: 60_000 }),
      acquireLock: () => {
        throw new Error('dry run must not acquire');
      },
      releaseLock: () => {
        throw new Error('dry run must not release');
      },
    }),
    out: (line) => out.push(line),
    err: () => {},
  };

  assert.equal(main([], options), 0);
  assert.deepEqual(out, [
    'would remove 1 temp dir(s) older than 60 min in /fake-tmp',
    '  /fake-tmp/aps-screenshots-demo (90m)',
  ]);
});

test('main apply skips a live-locked pinned root and still cleans other temp dirs', () => {
  const out = [];
  const removed = [];
  let released = false;
  const options = {
    root: '/fake-tmp',
    now: () => NOW,
    readdir: () => [entry('aps-screenshots-demo'), entry('aps-test-AAAAAA')],
    stat: statMap({ 'aps-screenshots-demo': OLD, 'aps-test-AAAAAA': OLD }),
    remove: (dir) => removed.push(dir),
    ...lockOptions({
      acquireLock: () => ({
        ok: false,
        lockPath: LOCK_PATH,
        holder: HOLDER,
        ageMs: 41_000,
        reason: 'held',
      }),
      releaseLock: () => {
        released = true;
        return true;
      },
    }),
    out: (line) => out.push(line),
    err: () => {},
  };

  assert.equal(main(['--older-than', '30', '--apply'], options), 0);
  assert.deepEqual(removed, ['/fake-tmp/aps-test-AAAAAA']);
  assert.equal(released, false, 'a refused acquire must not release the holder lock');
  assert.deepEqual(out, [
    'removed 1 temp dir(s) older than 30 min in /fake-tmp',
    'skipped /fake-tmp/aps-screenshots-demo: cannot acquire the screenshot capture lock ' +
      `${LOCK_PATH} (pid 4321 on host ci-2, started ${HOLDER.startedAt} (41s ago)); ` +
      'wait for it to finish',
  ]);
});

test('main apply re-checks freshness after acquiring the lock and releases it on skip', () => {
  const out = [];
  const removed = [];
  const events = [];
  let statCalls = 0;
  const options = {
    root: '/fake-tmp',
    now: () => NOW,
    readdir: () => [entry('aps-screenshots-demo')],
    stat: () => {
      statCalls += 1;
      if (statCalls === 1) return { mtimeMs: OLD, isDirectory: () => true };
      events.push('recheck');
      return { mtimeMs: FRESH, isDirectory: () => true };
    },
    remove: (dir) => {
      events.push('remove');
      removed.push(dir);
    },
    ...lockOptions({
      acquireLock: () => {
        events.push('acquire');
        return { ok: true, lock: LOCK_TOKEN };
      },
      releaseLock: () => {
        events.push('release');
        return true;
      },
    }),
    out: (line) => out.push(line),
    err: () => {},
  };

  assert.equal(main(['--older-than', '30', '--apply'], options), 0);
  assert.deepEqual(removed, []);
  assert.deepEqual(events, ['acquire', 'recheck', 'release']);
  assert.deepEqual(out, [
    'removed 0 temp dir(s) older than 30 min in /fake-tmp',
    'skipped /fake-tmp/aps-screenshots-demo: the fixture root became newer than the age cutoff',
  ]);
});

test('main apply skips a pinned root replaced by a non-directory after acquiring the lock', () => {
  const out = [];
  const removed = [];
  const events = [];
  let statCalls = 0;
  const options = {
    root: '/fake-tmp',
    now: () => NOW,
    readdir: () => [entry('aps-screenshots-demo')],
    stat: () => {
      statCalls += 1;
      if (statCalls === 1) return { mtimeMs: OLD, isDirectory: () => true };
      events.push('recheck');
      return { mtimeMs: OLD, isDirectory: () => false };
    },
    remove: (dir) => removed.push(dir),
    ...lockOptions({
      acquireLock: () => {
        events.push('acquire');
        return { ok: true, lock: LOCK_TOKEN };
      },
      releaseLock: () => {
        events.push('release');
        return true;
      },
    }),
    out: (line) => out.push(line),
    err: () => {},
  };

  assert.equal(main(['--older-than', '30', '--apply'], options), 0);
  assert.deepEqual(removed, []);
  assert.deepEqual(events, ['acquire', 'recheck', 'release']);
  assert.deepEqual(out, [
    'removed 0 temp dir(s) older than 30 min in /fake-tmp',
    'skipped /fake-tmp/aps-screenshots-demo: the fixture root is no longer a directory',
  ]);
});

test('main apply releases the lock when the pinned root vanishes after acquiring it', () => {
  const out = [];
  const removed = [];
  const events = [];
  let statCalls = 0;
  const options = {
    root: '/fake-tmp',
    now: () => NOW,
    readdir: () => [entry('aps-screenshots-demo')],
    stat: () => {
      statCalls += 1;
      if (statCalls === 1) return { mtimeMs: OLD, isDirectory: () => true };
      events.push('recheck');
      const error = new Error('ENOENT: fixture root is gone');
      error.code = 'ENOENT';
      throw error;
    },
    remove: (dir) => removed.push(dir),
    ...lockOptions({
      acquireLock: () => {
        events.push('acquire');
        return { ok: true, lock: LOCK_TOKEN };
      },
      releaseLock: () => {
        events.push('release');
        return true;
      },
    }),
    out: (line) => out.push(line),
    err: () => {},
  };

  assert.equal(main(['--older-than', '30', '--apply'], options), 0);
  assert.deepEqual(removed, []);
  assert.deepEqual(events, ['acquire', 'recheck', 'release']);
  assert.deepEqual(out, [
    'removed 0 temp dir(s) older than 30 min in /fake-tmp',
    'skipped /fake-tmp/aps-screenshots-demo: the fixture root is no longer present',
  ]);
});

test('main apply releases the lock when removing the pinned root throws', () => {
  const out = [];
  const events = [];
  let statCalls = 0;
  const options = {
    root: '/fake-tmp',
    now: () => NOW,
    readdir: () => [entry('aps-screenshots-demo')],
    stat: () => {
      statCalls += 1;
      if (statCalls > 1) events.push('recheck');
      return { mtimeMs: OLD, isDirectory: () => true };
    },
    remove: () => {
      events.push('remove');
      throw new Error('EPERM: cannot remove fixture root');
    },
    ...lockOptions({
      acquireLock: () => {
        events.push('acquire');
        return { ok: true, lock: LOCK_TOKEN };
      },
      releaseLock: () => {
        events.push('release');
        return true;
      },
    }),
    out: (line) => out.push(line),
    err: () => {},
  };

  assert.throws(
    () => main(['--older-than', '30', '--apply'], options),
    /EPERM: cannot remove fixture root/,
  );
  assert.deepEqual(events, ['acquire', 'recheck', 'remove', 'release']);
});

test('main apply skips the pinned root when lock acquisition throws', () => {
  const out = [];
  const removed = [];
  let released = false;
  const options = {
    root: '/fake-tmp',
    now: () => NOW,
    readdir: () => [entry('aps-screenshots-demo'), entry('aps-test-AAAAAA')],
    stat: statMap({ 'aps-screenshots-demo': OLD, 'aps-test-AAAAAA': OLD }),
    remove: (dir) => removed.push(dir),
    ...lockOptions({
      acquireLock: () => {
        const error = new Error('EACCES: cannot create lock');
        error.code = 'EACCES';
        throw error;
      },
      releaseLock: () => {
        released = true;
        return true;
      },
    }),
    out: (line) => out.push(line),
    err: () => {},
  };

  assert.equal(main(['--older-than', '30', '--apply'], options), 0);
  assert.deepEqual(removed, ['/fake-tmp/aps-test-AAAAAA']);
  assert.equal(released, false);
  assert.deepEqual(out, [
    'removed 1 temp dir(s) older than 30 min in /fake-tmp',
    'skipped /fake-tmp/aps-screenshots-demo: cannot acquire the screenshot capture lock ' +
      `${LOCK_PATH}: EACCES: cannot create lock`,
  ]);
});

test('main apply recovers a stale lock through the shared acquire policy', (t) => {
  const dir = testTmpDir('aps-clean-lock-');
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const lockPath = path.join(dir, 'aps-screenshots-demo.lock');
  writeFileSync(
    lockPath,
    JSON.stringify({
      tool: 'scripts/screenshots.mjs',
      pid: 9999,
      host: 'ci-2',
      startedAt: '2026-12-14T08:00:00.000Z',
    }),
  );
  const oldDate = new Date(NOW - 60 * MINUTE);
  utimesSync(lockPath, oldDate, oldDate);

  const removed = [];
  const options = {
    root: '/fake-tmp',
    now: () => NOW,
    readdir: () => [entry('aps-screenshots-demo')],
    stat: statMap({ 'aps-screenshots-demo': OLD }),
    remove: (candidate) => removed.push(candidate),
    lockPath,
    readLock: (opts) =>
      readScreenshotLockStatus({ ...opts, host: 'ci-2', isPidAlive: () => false }),
    acquireLock: (opts) =>
      acquireScreenshotLock({ ...opts, host: 'ci-2', isPidAlive: () => false, pid: 1234 }),
    releaseLock: releaseScreenshotLock,
    out: () => {},
    err: () => {},
  };

  assert.equal(main(['--older-than', '30', '--apply'], options), 0);
  assert.deepEqual(removed, ['/fake-tmp/aps-screenshots-demo']);
  assert.equal(existsSync(lockPath), false, 'the reclaimer must release its recovered lock');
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

test('clean-test-tmp coordinates through the shared screenshot lock', () => {
  const source = readFileSync(modulePath, 'utf8');

  assert.match(
    source,
    /import \{ SCREENSHOT_FIXTURE_LOCK, SCREENSHOT_FIXTURE_ROOT \} from '\.\/e2e\/screenshot-fixtures\.mjs';/,
    'the reclaimer must use the pinned fixture lock constant',
  );
  assert.match(
    source,
    /import \{\s*acquireScreenshotLock,\s*formatLockAge,\s*readScreenshotLockStatus,\s*releaseScreenshotLock,\s*\} from '\.\/e2e\/screenshot-lock\.mjs';/,
    'the reclaimer must reuse the shared lock policy',
  );
  assert.doesNotMatch(
    source,
    /\bunlinkSync\s*\(/,
    'only the lock module may remove a lock file',
  );
});
