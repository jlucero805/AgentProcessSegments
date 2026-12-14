import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  describeFixtureRootSpace,
  readFixtureRootSpace,
  SCREENSHOT_FIXTURE_LOCK,
  SCREENSHOT_FIXTURE_PATHS,
  SCREENSHOT_FIXTURE_REQUIRED_BYTES,
  SCREENSHOT_FIXTURE_ROOT,
} from './screenshot-fixtures.mjs';

const modulePath = fileURLToPath(new URL('./screenshot-fixtures.mjs', import.meta.url));

test('the visible screenshot fixture root is a literal outside the checkout', () => {
  assert.equal(SCREENSHOT_FIXTURE_ROOT, '/tmp/aps-screenshots-demo');
  assert.equal(path.isAbsolute(SCREENSHOT_FIXTURE_ROOT), true);

  assert.deepEqual(SCREENSHOT_FIXTURE_PATHS, {
    demoRoot: '/tmp/aps-screenshots-demo',
    pluginsDir: '/tmp/aps-screenshots-demo/plugins',
    terminalCwd: '/tmp/aps-screenshots-demo/repo',
  });
  assert.equal(SCREENSHOT_FIXTURE_PATHS.demoRoot, SCREENSHOT_FIXTURE_ROOT);
  assert.equal(
    path.relative(SCREENSHOT_FIXTURE_ROOT, SCREENSHOT_FIXTURE_PATHS.pluginsDir),
    'plugins',
  );
  assert.equal(
    path.relative(SCREENSHOT_FIXTURE_ROOT, SCREENSHOT_FIXTURE_PATHS.terminalCwd),
    'repo',
  );
  assert.equal(Object.isFrozen(SCREENSHOT_FIXTURE_PATHS), true);
});

test('the capture lock is a sibling of the pinned fixture root', () => {
  assert.equal(SCREENSHOT_FIXTURE_LOCK, '/tmp/aps-screenshots-demo.lock');
  assert.equal(path.isAbsolute(SCREENSHOT_FIXTURE_LOCK), true);
  assert.equal(path.dirname(SCREENSHOT_FIXTURE_LOCK), path.dirname(SCREENSHOT_FIXTURE_ROOT));
  assert.equal(
    path.relative(SCREENSHOT_FIXTURE_ROOT, SCREENSHOT_FIXTURE_LOCK),
    '../aps-screenshots-demo.lock',
    'the lock must not live inside the root the capture deletes',
  );
  assert.equal(SCREENSHOT_FIXTURE_LOCK.startsWith(`${SCREENSHOT_FIXTURE_ROOT}/`), false);
});

test('the visible screenshot fixture paths do not inherit TMPDIR', () => {
  const original = process.env.TMPDIR;
  try {
    for (const value of ['/tmp/opencode/aps-tmp', '/var/tmp', undefined]) {
      if (value === undefined) delete process.env.TMPDIR;
      else process.env.TMPDIR = value;
      assert.deepEqual(
        SCREENSHOT_FIXTURE_PATHS,
        {
          demoRoot: '/tmp/aps-screenshots-demo',
          pluginsDir: '/tmp/aps-screenshots-demo/plugins',
          terminalCwd: '/tmp/aps-screenshots-demo/repo',
        },
        `fixture paths changed under TMPDIR=${value ?? '(unset)'}`,
      );
      assert.equal(
        SCREENSHOT_FIXTURE_LOCK,
        '/tmp/aps-screenshots-demo.lock',
        `lock path changed under TMPDIR=${value ?? '(unset)'}`,
      );
    }
  } finally {
    if (original === undefined) delete process.env.TMPDIR;
    else process.env.TMPDIR = original;
  }
});

test('the fixture module has no host temp or environment source', () => {
  const source = readFileSync(modulePath, 'utf8');
  const code = source
    .split('\n')
    .filter((line) => !line.trimStart().startsWith('//'))
    .join('\n');

  assert.doesNotMatch(code, /\bfrom\s+['"]node:os['"]/);
  assert.doesNotMatch(code, /\bos\.tmpdir\s*\(/);
  assert.doesNotMatch(code, /\bprocess\.env\b/);
});

const MIB = 1024 * 1024;

function statfsError(code, target) {
  const error = new Error(`${code}: statfs failed on '${target}'`);
  error.code = code;
  return error;
}

function spaceFor(availableBytes, probe = '/tmp') {
  return { ok: true, probe, availableBytes };
}

test('the pinned fixture root requires a documented free-space floor', () => {
  assert.equal(SCREENSHOT_FIXTURE_REQUIRED_BYTES, 256 * MIB);
  assert.equal(Number.isInteger(SCREENSHOT_FIXTURE_REQUIRED_BYTES), true);
});

test('sufficient free space for the pinned root produces no refusal', () => {
  assert.deepEqual(
    describeFixtureRootSpace({ space: spaceFor(SCREENSHOT_FIXTURE_REQUIRED_BYTES) }),
    [],
  );
  assert.deepEqual(
    describeFixtureRootSpace({ space: spaceFor(SCREENSHOT_FIXTURE_REQUIRED_BYTES + 1) }),
    [],
  );
});

test('insufficient free space names the root, both amounts, and the TMPDIR limit', () => {
  const available = 24 * MIB;
  const lines = describeFixtureRootSpace({ space: spaceFor(available) });
  const text = lines.join('\n');

  assert.ok(lines.length > 0, 'a shortage must print a refusal');
  assert.match(text, /not enough space for the pinned screenshot fixture root/);
  assert.match(text, /root: \/tmp\/aps-screenshots-demo/);
  assert.match(text, /filesystem: \/tmp/);
  assert.match(text, /needs: 256 MiB \(268435456 bytes\) free/);
  assert.match(text, /available: 24 MiB \(25165824 bytes\)/);
  assert.match(text, /TMPDIR cannot relocate \/tmp\/aps-screenshots-demo/);
  assert.match(text, /--accept-environment-change/);
  assert.match(text, /the capture deletes and reseeds the pinned root itself/);
  assert.doesNotMatch(text, /skipp/i, 'a shortage is a refusal, never a skip');
});

test('a missing pinned root probes its nearest existing ancestor', () => {
  const calls = [];
  const statfs = (target) => {
    calls.push(target);
    if (target === SCREENSHOT_FIXTURE_ROOT) throw statfsError('ENOENT', target);
    return { bavail: 65536, bsize: 4096 };
  };

  const space = readFixtureRootSpace(undefined, statfs);

  assert.deepEqual(calls, [SCREENSHOT_FIXTURE_ROOT, '/tmp']);
  assert.deepEqual(space, { ok: true, probe: '/tmp', availableBytes: 65536 * 4096 });
  assert.deepEqual(describeFixtureRootSpace({ space }), []);
});

test('an unreadable pinned root fails closed without walking to another filesystem', () => {
  const calls = [];
  const statfs = (target) => {
    calls.push(target);
    throw statfsError('EACCES', target);
  };

  const space = readFixtureRootSpace(undefined, statfs);

  assert.deepEqual(calls, [SCREENSHOT_FIXTURE_ROOT], 'only ENOENT/ENOTDIR may walk up');
  assert.equal(space.ok, false);
  assert.equal(space.probe, SCREENSHOT_FIXTURE_ROOT);
  assert.equal(space.error.code, 'EACCES');

  const text = describeFixtureRootSpace({ space }).join('\n');
  assert.match(text, /cannot verify free space for the pinned screenshot fixture root/);
  assert.match(text, /error \(EACCES\)/);
  assert.match(text, /refuses instead of skipping this check/);
});

test('a statfs failure on every path fails closed at the filesystem root', () => {
  const calls = [];
  const statfs = (target) => {
    calls.push(target);
    throw statfsError('ENOENT', target);
  };

  const space = readFixtureRootSpace(undefined, statfs);

  assert.equal(space.ok, false);
  assert.equal(space.probe, '/');
  assert.equal(space.error.code, 'ENOENT');
  assert.equal(calls.at(-1), '/');
  assert.match(describeFixtureRootSpace({ space }).join('\n'), /cannot verify free space/);
});

test('the real statfs probe reads the fixture root filesystem', () => {
  const space = readFixtureRootSpace();

  assert.equal(space.ok, true, 'statfs must work on a supported host');
  assert.equal(Number.isFinite(space.availableBytes), true);
  assert.ok(space.availableBytes >= 0);
});
