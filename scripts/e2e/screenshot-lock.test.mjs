import assert from 'node:assert/strict';
import * as nodeFs from 'node:fs';
import {
  existsSync,
  readFileSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import {
  acquireScreenshotLock,
  classifyScreenshotLock,
  defaultIsPidAlive,
  formatLockAge,
  formatLockHeldLines,
  LOCK_MAX_AGE_MS,
  LOCK_WRITE_GRACE_MS,
  parseScreenshotLock,
  readScreenshotLockStatus,
  releaseScreenshotLock,
  SCREENSHOT_LOCK_TOOL,
} from './screenshot-lock.mjs';
import { testTmpDir } from '../test-tmp.mjs';

const NOW = 1_700_000_000_000;
const SAME_HOST = 'ci-2';
const STARTED_AT = '2026-12-14T08:30:00.000Z';

function tempLock(t, name = 'aps-screenshots-demo.lock') {
  const dir = testTmpDir('aps-screenshot-lock-');
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return path.join(dir, name);
}

function payload(overrides = {}) {
  return {
    tool: SCREENSHOT_LOCK_TOOL,
    pid: 4321,
    host: SAME_HOST,
    startedAt: STARTED_AT,
    ...overrides,
  };
}

function writeLock(lockPath, value, mtime = NOW) {
  writeFileSync(lockPath, typeof value === 'string' ? value : JSON.stringify(value));
  touch(lockPath, mtime);
}

function touch(lockPath, mtime) {
  const date = new Date(mtime);
  utimesSync(lockPath, date, date);
}

function acquire(lockPath, overrides = {}) {
  return acquireScreenshotLock({
    lockPath,
    now: () => NOW,
    host: SAME_HOST,
    isPidAlive: () => false,
    ...overrides,
  });
}

test('exports the bounded staleness and write-grace constants', () => {
  assert.equal(LOCK_MAX_AGE_MS, 15 * 60_000);
  assert.equal(LOCK_WRITE_GRACE_MS, 10_000);
  assert.ok(LOCK_MAX_AGE_MS > LOCK_WRITE_GRACE_MS);
  assert.equal(SCREENSHOT_LOCK_TOOL, 'scripts/screenshots.mjs');
});

test('a fresh acquire writes the holder payload to an exclusive file', (t) => {
  const lockPath = tempLock(t);
  const state = acquire(lockPath, { pid: 1234 });

  assert.equal(state.ok, true);
  assert.deepEqual(state.lock, {
    lockPath,
    pid: 1234,
    host: SAME_HOST,
    startedAt: new Date(NOW).toISOString(),
  });
  assert.deepEqual(JSON.parse(readFileSync(lockPath, 'utf8')), payload({
    pid: 1234,
    startedAt: new Date(NOW).toISOString(),
  }));
  assert.equal((statSync(lockPath).mode & 0o600) === 0o600, true);
});

test('a second acquire reports the live holder without deleting the lock', (t) => {
  const lockPath = tempLock(t);
  assert.equal(acquire(lockPath, { pid: 1234 }).ok, true);
  touch(lockPath, NOW);
  const before = readFileSync(lockPath, 'utf8');

  const state = acquire(lockPath, {
    now: () => NOW + 41_000,
    isPidAlive: (pid) => pid === 1234,
  });

  assert.equal(state.ok, false);
  assert.equal(state.reason, 'held');
  assert.equal(state.ageMs, 41_000);
  assert.deepEqual(state.holder, payload({ pid: 1234, startedAt: new Date(NOW).toISOString() }));
  assert.equal(readFileSync(lockPath, 'utf8'), before);

  const lines = formatLockHeldLines(state);
  assert.match(lines[0], /another capture is using .*aps-screenshots-demo\.lock/);
  assert.match(lines[1], /pid 1234 on host ci-2.*41s ago/);
  assert.match(lines.at(-1), /remove the lock file and rerun/);
});

test('release removes an owned lock and is idempotent', (t) => {
  const lockPath = tempLock(t);
  const state = acquire(lockPath, { pid: 1234 });
  assert.equal(state.ok, true);

  assert.equal(releaseScreenshotLock(state.lock), true);
  assert.equal(existsSync(lockPath), false);
  assert.equal(releaseScreenshotLock(state.lock), false);
  assert.equal(releaseScreenshotLock(null), false);
});

test('release leaves a successor lock alone', (t) => {
  const lockPath = tempLock(t);
  const state = acquire(lockPath, { pid: 1234 });
  assert.equal(state.ok, true);

  writeLock(lockPath, payload({ pid: 9999, startedAt: '2026-12-14T09:00:00.000Z' }));

  assert.equal(releaseScreenshotLock(state.lock), false);
  assert.equal(parseScreenshotLock(readFileSync(lockPath, 'utf8')).pid, 9999);
});

test('a dead same-host holder is recovered with one visible line', (t) => {
  const lockPath = tempLock(t);
  writeLock(lockPath, payload({ pid: 9999 }), NOW - 60_000);
  const logs = [];

  const state = acquire(lockPath, {
    pid: 1234,
    isPidAlive: (pid) => pid !== 9999,
    log: (line) => logs.push(line),
  });

  assert.equal(state.ok, true);
  assert.equal(logs.length, 1);
  assert.match(logs[0], /recovering stale lock .*aps-screenshots-demo\.lock/);
  assert.match(logs[0], /pid 9999, age 60s/);
  assert.equal(parseScreenshotLock(readFileSync(lockPath, 'utf8')).pid, 1234);
});

test('a live same-host pid is recovered once the lock is past the bound', (t) => {
  const lockPath = tempLock(t);
  writeLock(lockPath, payload({ pid: 1234 }), NOW - LOCK_MAX_AGE_MS);
  const logs = [];

  const state = acquire(lockPath, {
    pid: 4321,
    isPidAlive: () => true,
    log: (line) => logs.push(line),
  });

  assert.equal(state.ok, true);
  assert.equal(logs.length, 1);
  assert.equal(parseScreenshotLock(readFileSync(lockPath, 'utf8')).pid, 4321);
});

test('a foreign host holds until the bounded age without probing its pid', (t) => {
  const young = tempLock(t, 'young.lock');
  writeLock(young, payload({ host: 'other-host' }), NOW - 60_000);
  const state = acquire(young, {
    isPidAlive: () => {
      throw new Error('a foreign pid must not be probed');
    },
  });
  assert.equal(state.ok, false);
  assert.equal(state.reason, 'held');
  assert.equal(state.holder.host, 'other-host');

  const old = tempLock(t, 'old.lock');
  writeLock(old, payload({ host: 'other-host' }), NOW - LOCK_MAX_AGE_MS);
  const recovered = acquire(old, { pid: 1234 });
  assert.equal(recovered.ok, true);
});

test('young unreadable locks stay; older ones are recovered', (t) => {
  const young = tempLock(t, 'young.lock');
  writeLock(young, '', NOW - 1_000);
  const state = acquire(young);
  assert.equal(state.ok, false);
  assert.equal(state.reason, 'unreadable');
  assert.equal(state.holder, null);
  assert.equal(readFileSync(young, 'utf8'), '');
  assert.match(formatLockHeldLines(state)[1], /holder: unknown \(lock written 1s ago\)/);

  const old = tempLock(t, 'old.lock');
  writeLock(old, '{"pid": "not-a-number"}', NOW - LOCK_WRITE_GRACE_MS);
  const recovered = acquire(old, { pid: 1234 });
  assert.equal(recovered.ok, true);
  assert.equal(parseScreenshotLock(readFileSync(old, 'utf8')).pid, 1234);
});

test('a lost recovery race is reported once instead of retried forever', (t) => {
  const lockPath = tempLock(t);
  writeLock(lockPath, payload({ pid: 9999 }), NOW - 60_000);
  const logs = [];
  let writes = 0;
  const fs = {
    ...nodeFs,
    unlinkSync(target) {
      nodeFs.unlinkSync(target);
      // A rival run claims the lock between our unlink and our retry.
      writeLock(target, payload({ pid: 8888 }));
    },
    writeFileSync(...args) {
      writes += 1;
      return nodeFs.writeFileSync(...args);
    },
  };

  const state = acquire(lockPath, { fs, pid: 1234, log: (line) => logs.push(line) });

  assert.equal(state.ok, false);
  assert.equal(state.reason, 'race');
  assert.equal(state.holder.pid, 8888);
  assert.equal(writes, 2, 'acquisition must attempt the exclusive create at most twice');
  assert.match(formatLockHeldLines(state)[1], /pid 8888/);
  assert.match(formatLockHeldLines(state).join('\n'), /claimed the lock while this run was starting/);
});

test('a mtime in the future cannot make a live lock look stale', () => {
  assert.equal(
    classifyScreenshotLock({
      holder: payload(),
      ageMs: -5_000,
      host: SAME_HOST,
      isPidAlive: () => true,
    }),
    'live',
  );
});

test('lock status reads absent without creating the file', (t) => {
  const lockPath = tempLock(t);

  assert.deepEqual(
    readScreenshotLockStatus({
      lockPath,
      now: () => NOW,
      host: SAME_HOST,
      isPidAlive: () => false,
    }),
    { state: 'absent', lockPath },
  );
  assert.equal(existsSync(lockPath), false);
});

test('lock status reports a live holder without modifying the lock', (t) => {
  const lockPath = tempLock(t);
  writeLock(lockPath, payload({ pid: 1234 }), NOW - 41_000);
  const before = readFileSync(lockPath, 'utf8');

  const status = readScreenshotLockStatus({
    lockPath,
    now: () => NOW,
    host: SAME_HOST,
    isPidAlive: (pid) => pid === 1234,
  });

  assert.deepEqual(status, {
    state: 'live',
    lockPath,
    holder: payload({ pid: 1234 }),
    ageMs: 41_000,
  });
  assert.equal(readFileSync(lockPath, 'utf8'), before);
});

test('lock status reports stale without recovering or removing the lock', (t) => {
  const lockPath = tempLock(t);
  writeLock(lockPath, payload({ pid: 9999 }), NOW - 60_000);
  const before = readFileSync(lockPath, 'utf8');

  const status = readScreenshotLockStatus({
    lockPath,
    now: () => NOW,
    host: SAME_HOST,
    isPidAlive: () => false,
  });

  assert.equal(status.state, 'stale');
  assert.equal(status.holder.pid, 9999);
  assert.equal(status.ageMs, 60_000);
  assert.equal(readFileSync(lockPath, 'utf8'), before);
  assert.equal(existsSync(lockPath), true);
});

test('lock status reports unknown for an unreadable lock path', (t) => {
  const lockPath = tempLock(t);
  const error = Object.assign(new Error('permission denied'), { code: 'EACCES' });

  const status = readScreenshotLockStatus({
    lockPath,
    now: () => NOW,
    host: SAME_HOST,
    isPidAlive: () => false,
    fs: {
      readFileSync: () => {
        throw error;
      },
    },
  });

  assert.deepEqual(status, {
    state: 'unknown',
    lockPath,
    error: { code: 'EACCES', message: 'permission denied' },
  });
});

test('formatLockAge renders compact seconds, minutes, and hours', () => {
  assert.equal(formatLockAge(41_000), '41s');
  assert.equal(formatLockAge(120_000), '2m');
  assert.equal(formatLockAge(120 * 60_000), '2h');
});

test('the default pid probe accepts this process and rejects unusable pids', () => {
  assert.equal(defaultIsPidAlive(process.pid), true);
  assert.equal(defaultIsPidAlive(0), false);
  assert.equal(defaultIsPidAlive(-1), false);
  assert.equal(defaultIsPidAlive(0.5), false);
});

test('a corrupt payload parses as no holder', () => {
  for (const raw of ['', '{', 'null', '[]', '{"pid": 1234}', '{"pid": 0, "host": "h", "startedAt": "t"}']) {
    assert.equal(parseScreenshotLock(raw), null, `parsed ${JSON.stringify(raw)}`);
  }
  assert.deepEqual(parseScreenshotLock(JSON.stringify({ pid: 7, host: 'h', startedAt: 't' })), {
    pid: 7,
    host: 'h',
    startedAt: 't',
    tool: null,
  });
});
