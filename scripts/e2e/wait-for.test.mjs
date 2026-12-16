import assert from 'node:assert/strict';
import { readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { waitFor } from './wait-for.mjs';
import { testTmpDir } from '../test-tmp.mjs';

const scriptsRoot = path.resolve(fileURLToPath(new URL('..', import.meta.url)));
const helperName = path.join(scriptsRoot, 'e2e', 'wait-for.mjs');
const guardName = path.join(scriptsRoot, 'e2e', 'wait-for.test.mjs');

function fakeClock(start = 0) {
  let current = start;
  const sleeps = [];
  return {
    now: () => current,
    sleep: async (ms) => {
      sleeps.push(ms);
      current += ms;
    },
    sleeps,
  };
}

function mjsFiles(dir) {
  const files = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) files.push(...mjsFiles(full));
    else if (entry.name.endsWith('.mjs')) files.push(full);
  }
  return files;
}

// Any local binding named `waitFor` re-splits the helper, whatever shape it
// takes: a function declaration (optionally async/exported), a const/let/var
// binding, or a re-export alias. The line-start anchor keeps comments, strings,
// and call sites out, and the name boundary keeps longer names such as
// waitForBrain or waitForText from matching.
const DECLARATIONS = [
  /^\s*(?:export\s+)?(?:async\s+)?function\s+waitFor\s*\(/,
  /^\s*(?:export\s+)?(?:const|let|var)\s+waitFor\s*=/,
  /^\s*export\s*\{[^}]*\bas\s+waitFor\b/,
];

function scanOffenders(root, { skip = [] } = {}) {
  const skipped = new Set(skip.map((file) => path.resolve(file)));
  const offenders = [];
  for (const file of mjsFiles(root)) {
    const resolved = path.resolve(file);
    if (skipped.has(resolved)) continue;
    const source = readFileSync(resolved, 'utf8');
    const declares = source.split(/\r?\n/).some((line) => DECLARATIONS.some((rx) => rx.test(line)));
    if (declares) offenders.push(path.relative(root, resolved));
  }
  return offenders;
}

test('returns immediately on a truthy check without sleeping', async () => {
  const clock = fakeClock();
  let checks = 0;

  const value = await waitFor(
    () => {
      checks += 1;
      return 'ready';
    },
    { label: 'the widget', now: clock.now, sleep: clock.sleep },
  );

  assert.equal(value, 'ready');
  assert.equal(checks, 1);
  assert.deepEqual(clock.sleeps, []);
});

test('keeps polling while the check is false and returns the resolved value', async () => {
  const clock = fakeClock();
  const results = [false, undefined, 'ready'];
  let checks = 0;

  const value = await waitFor(
    () => results[checks++],
    { label: 'the widget', timeout: 1_000, interval: 100, now: clock.now, sleep: clock.sleep },
  );

  assert.equal(value, 'ready');
  assert.equal(checks, 3);
  assert.deepEqual(clock.sleeps, [100, 100]);
});

test('throws at the deadline with the label', async () => {
  const clock = fakeClock();
  let checks = 0;

  await assert.rejects(
    waitFor(
      () => {
        checks += 1;
        return false;
      },
      { label: 'the widget', timeout: 250, interval: 100, now: clock.now, sleep: clock.sleep },
    ),
    { message: 'timed out waiting for the widget' },
  );

  assert.equal(checks, 3);
  assert.deepEqual(clock.sleeps, [100, 100, 100]);
});

test('a throwing predicate is retried and reported on timeout', async () => {
  const clock = fakeClock();
  let checks = 0;

  const value = await waitFor(
    () => {
      checks += 1;
      if (checks === 1) throw new Error('not ready');
      return 'ready';
    },
    { label: 'the widget', timeout: 500, interval: 100, now: clock.now, sleep: clock.sleep },
  );
  assert.equal(value, 'ready');
  assert.equal(checks, 2);

  const failingClock = fakeClock();
  await assert.rejects(
    waitFor(
      () => {
        throw new Error('boom');
      },
      {
        label: 'the widget',
        timeout: 200,
        interval: 100,
        now: failingClock.now,
        sleep: failingClock.sleep,
      },
    ),
    { message: 'timed out waiting for the widget: boom' },
  );
});

test('failFast short-circuits before the check and sleep', async () => {
  const clock = fakeClock();
  let checks = 0;
  let sleeps = 0;

  await assert.rejects(
    waitFor(
      () => {
        checks += 1;
        return true;
      },
      {
        label: 'the widget',
        failFast: () => 'the child exited',
        now: clock.now,
        sleep: async () => {
          sleeps += 1;
        },
      },
    ),
    { message: 'the child exited' },
  );

  assert.equal(checks, 0);
  assert.equal(sleeps, 0);

  const value = await waitFor(() => 'ready', {
    label: 'the widget',
    failFast: () => null,
    now: clock.now,
    sleep: clock.sleep,
  });
  assert.equal(value, 'ready');
});

test('timeoutDetail appends late context after the last error', async () => {
  const clock = fakeClock();
  let details = 0;

  await assert.rejects(
    waitFor(
      () => {
        throw new Error('boom');
      },
      {
        label: 'the brain',
        timeout: 200,
        interval: 100,
        timeoutDetail: () => {
          details += 1;
          return 'child log line';
        },
        now: clock.now,
        sleep: clock.sleep,
      },
    ),
    { message: 'timed out waiting for the brain: boom\nchild log line' },
  );

  assert.equal(details, 1);
});

test('timeoutDetail accepts a string and appends it after the last error', async () => {
  const clock = fakeClock();

  await assert.rejects(
    waitFor(
      () => {
        throw new Error('boom');
      },
      {
        label: 'the brain',
        timeout: 200,
        interval: 100,
        timeoutDetail: 'child log line',
        now: clock.now,
        sleep: clock.sleep,
      },
    ),
    { message: 'timed out waiting for the brain: boom\nchild log line' },
  );
});

test('one waitFor declaration remains and all five drivers import it', () => {
  assert.deepEqual(scanOffenders(scriptsRoot, { skip: [guardName] }).sort(), [
    path.join('e2e', 'wait-for.mjs'),
  ]);
  assert.match(readFileSync(helperName, 'utf8'), /export async function waitFor\(/);

  for (const driver of [
    'e2e.mjs',
    'screenshots.mjs',
    'systemd-sandbox-probe.mjs',
    'claude-mock-smoke.mjs',
    'web-stress.test.mjs',
  ]) {
    const source = readFileSync(path.join(scriptsRoot, driver), 'utf8');
    assert.match(
      source,
      /import \{ waitFor \} from '\.\/e2e\/wait-for\.mjs';/,
      `${driver} must import the shared waitFor`,
    );
  }
});

test('the declaration guard catches every local waitFor binding shape', (t) => {
  const dir = testTmpDir('aps-waitfor-guard-');
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const fixtures = {
    'arrow-const.mjs': 'const waitFor = () => {};\n',
    'exported-let.mjs': 'export let waitFor = make();\n',
    'var-binding.mjs': 'var waitFor = make();\n',
    'reexport-alias.mjs': "export { poll as waitFor } from './poll.mjs';\n",
    'plain-reexport.mjs': 'export { waitFor };\n',
    'longer-names.mjs':
      'async function waitForBrain() {}\n' +
      'const waitForText = 1;\n' +
      'const waitForPidsGone = () => [];\n' +
      'const waitForSource = "text";\n',
    'comments-and-calls.mjs': '// const waitFor = () => {};\nawait waitFor(() => true);\n',
  };
  for (const [name, source] of Object.entries(fixtures)) {
    writeFileSync(path.join(dir, name), source);
  }

  assert.deepEqual(scanOffenders(dir).sort(), [
    'arrow-const.mjs',
    'exported-let.mjs',
    'reexport-alias.mjs',
    'var-binding.mjs',
  ]);
});
