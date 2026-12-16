import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  describeCaptureTempSpace,
  describeFixtureRootSpace,
  isSameFilesystem,
  readCaptureTempSpace,
  readFixtureRootSpace,
  SCREENSHOT_FIXTURE_LOCK,
  SCREENSHOT_FIXTURE_PATHS,
  SCREENSHOT_FIXTURE_REQUIRED_BYTES,
  SCREENSHOT_FIXTURE_ROOT,
  SCREENSHOT_TEMP_REQUIRED_BYTES,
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

test('the hidden capture temp tree requires the same documented free-space floor', () => {
  assert.equal(SCREENSHOT_TEMP_REQUIRED_BYTES, 256 * MIB);
  assert.equal(SCREENSHOT_TEMP_REQUIRED_BYTES, SCREENSHOT_FIXTURE_REQUIRED_BYTES);
  assert.equal(Number.isInteger(SCREENSHOT_TEMP_REQUIRED_BYTES), true);
});

test('sufficient free space for the hidden capture temp tree produces no refusal', () => {
  const root = '/var/tmp';
  assert.deepEqual(
    describeCaptureTempSpace({
      root,
      space: spaceFor(SCREENSHOT_TEMP_REQUIRED_BYTES, root),
    }),
    [],
  );
  assert.deepEqual(
    describeCaptureTempSpace({
      root,
      space: spaceFor(SCREENSHOT_TEMP_REQUIRED_BYTES + 1, root),
    }),
    [],
  );
});

test('insufficient hidden temp space names the tree, profile, amounts, and TMPDIR guidance', () => {
  const root = '/var/tmp';
  const available = 24 * MIB;
  const lines = describeCaptureTempSpace({
    root,
    space: spaceFor(available, root),
  });
  const text = lines.join('\n');

  assert.ok(lines.length > 0, 'a shortage must print a refusal');
  assert.match(text, /not enough space for the hidden screenshot capture temp tree and browser profile/);
  assert.match(text, /root: \/var\/tmp/);
  assert.match(text, /filesystem: \/var\/tmp/);
  assert.match(text, /needs: 256 MiB \(268435456 bytes\) free/);
  assert.match(text, /available: 24 MiB \(25165824 bytes\)/);
  assert.match(text, /TMPDIR selects \/var\/tmp/);
  assert.match(text, /point TMPDIR at a filesystem with space/);
  assert.match(text, /capture refuses instead of skipping/);
  assert.doesNotMatch(text, /cannot relocate/, 'TMPDIR can relocate the hidden temp tree');
  assert.doesNotMatch(text, /recapture|accept-environment-change|moving the root/i);
  assert.doesNotMatch(text, /SKIPPED|nothing was captured|was skipped/, 'a shortage is a refusal');
});

test('the hidden temp probe walks to the nearest existing ancestor', () => {
  const root = '/var/tmp/aps-capture-root';
  const calls = [];
  const statfs = (target) => {
    calls.push(target);
    if (target === root) throw statfsError('ENOENT', target);
    return { bavail: 65536, bsize: 4096 };
  };

  const space = readCaptureTempSpace(root, statfs);

  assert.deepEqual(calls, [root, '/var/tmp']);
  assert.deepEqual(space, { ok: true, probe: '/var/tmp', availableBytes: 65536 * 4096 });
  assert.deepEqual(describeCaptureTempSpace({ root, space }), []);
});

test('an unreadable hidden temp root fails closed without walking to another filesystem', () => {
  const root = '/var/tmp/aps-capture-root';
  const calls = [];
  const statfs = (target) => {
    calls.push(target);
    throw statfsError('EACCES', target);
  };

  const space = readCaptureTempSpace(root, statfs);

  assert.deepEqual(calls, [root], 'only ENOENT/ENOTDIR may walk up');
  assert.equal(space.ok, false);
  assert.equal(space.probe, root);
  assert.equal(space.error.code, 'EACCES');

  const text = describeCaptureTempSpace({ root, space }).join('\n');
  assert.match(text, /cannot verify free space for the hidden screenshot capture temp tree and browser profile/);
  assert.match(text, /root: \/var\/tmp\/aps-capture-root/);
  assert.match(text, /probe: \/var\/tmp\/aps-capture-root/);
  assert.match(text, /error \(EACCES\)/);
  assert.match(text, /refuses instead of skipping this check/);
});

test('a statfs failure on every hidden temp path fails closed at the filesystem root', () => {
  const root = '/var/tmp/aps-capture-root';
  const calls = [];
  const statfs = (target) => {
    calls.push(target);
    throw statfsError('ENOENT', target);
  };

  const space = readCaptureTempSpace(root, statfs);

  assert.equal(space.ok, false);
  assert.equal(space.probe, '/');
  assert.equal(space.error.code, 'ENOENT');
  assert.equal(calls.at(-1), '/');
  assert.match(describeCaptureTempSpace({ root, space }).join('\n'), /cannot verify free space/);
});

test('same-filesystem dedupe compares probed device ids and fails open to both checks', () => {
  const fixtureSpace = spaceFor(1024, '/tmp/aps-screenshots-demo');
  const tempSpace = spaceFor(1024, '/tmp');

  assert.equal(
    isSameFilesystem({
      first: fixtureSpace,
      second: tempSpace,
      deviceOf: () => 7,
    }),
    true,
  );
  assert.equal(
    isSameFilesystem({
      first: fixtureSpace,
      second: spaceFor(1024, '/var/tmp'),
      deviceOf: (probe) => (probe === '/var/tmp' ? 8 : 7),
    }),
    false,
  );

  let calls = 0;
  const deviceOf = () => {
    calls += 1;
    return 7;
  };
  assert.equal(
    isSameFilesystem({
      first: { ok: false, probe: '/tmp', error: { code: 'EACCES', message: 'denied' } },
      second: tempSpace,
      deviceOf,
    }),
    false,
  );
  assert.equal(calls, 0, 'unreadable targets must be reported independently');
  assert.equal(
    isSameFilesystem({
      first: fixtureSpace,
      second: tempSpace,
      deviceOf: () => {
        throw new Error('stat failed');
      },
    }),
    false,
    'a failed device probe must keep both checks instead of hiding one',
  );
  assert.throws(
    () => isSameFilesystem({ first: fixtureSpace, second: tempSpace }),
    /deviceOf must be a function/,
  );
});
