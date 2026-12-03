import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import test from 'node:test';
import { installPinnedClock, SCREENSHOT_NOW } from './pinned-clock.mjs';

const preload = fileURLToPath(new URL('./pinned-clock-preload.mjs', import.meta.url));

test('the screenshot instant is a fixed UTC millisecond', () => {
  assert.equal(SCREENSHOT_NOW, Date.parse('2026-12-02T21:47:00.000Z'));
  assert.ok(Number.isSafeInteger(SCREENSHOT_NOW));
  assert.equal(new Date(SCREENSHOT_NOW).toISOString(), '2026-12-02T21:47:00.000Z');
});

test('the installer pins now and zero-argument construction but preserves arguments', () => {
  const RealDate = Date;
  const target = { Date: RealDate };
  installPinnedClock(SCREENSHOT_NOW, target);

  assert.equal(target.Date.now(), SCREENSHOT_NOW);
  const pinned = new target.Date();
  assert.equal(pinned.getTime(), SCREENSHOT_NOW);
  assert.ok(pinned instanceof RealDate, 'the pinned Date must remain a Date');
  assert.equal(new target.Date(0).toISOString(), '1970-01-01T00:00:00.000Z');
  assert.equal(
    new target.Date('2020-01-02T03:04:05.000Z').toISOString(),
    '2020-01-02T03:04:05.000Z',
  );
  assert.equal(new target.Date(2020, 0, 2, 3, 4, 5).getFullYear(), 2020);
  assert.equal(target.Date.parse('1970-01-01T00:00:00.000Z'), 0);
  assert.equal(target.Date.UTC(1970, 0, 1), 0);
});

test('the --import preload installs the fixed clock in a child process', () => {
  const script = [
    "process.stdout.write(JSON.stringify({",
    'now: Date.now(),',
    'iso: new Date().toISOString(),',
    "epoch: new Date(0).toISOString(),",
    '}))',
  ].join('');
  const result = spawnSync(
    process.execPath,
    ['--import', pathToFileURL(preload).href, '-e', script],
    { encoding: 'utf8' },
  );

  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(JSON.parse(result.stdout), {
    now: SCREENSHOT_NOW,
    iso: '2026-12-02T21:47:00.000Z',
    epoch: '1970-01-01T00:00:00.000Z',
  });
});
