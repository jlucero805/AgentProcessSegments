import assert from 'node:assert/strict';
import * as nodeFs from 'node:fs';
import {
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { testTmpDir } from '../test-tmp.mjs';
import {
  claimFixtureRoot,
  classifyFixtureRoot,
  describeFixtureRootReason,
  describeFixtureRootSpace,
  fixtureMarkerPayload,
  formatFixtureRootRefusalLines,
  inspectFixtureRoot,
  isValidFixtureMarker,
  readFixtureRootSpace,
  SCREENSHOT_FIXTURE_LOCK,
  SCREENSHOT_FIXTURE_MARKER,
  SCREENSHOT_FIXTURE_MARKER_NAME,
  SCREENSHOT_FIXTURE_MARKER_TOOL,
  SCREENSHOT_FIXTURE_MARKER_VERSION,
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

function fixtureTmp(t, prefix = 'aps-fixture-owner-') {
  const dir = testTmpDir(prefix);
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function tempRoot(t) {
  const dir = fixtureTmp(t);
  const root = path.join(dir, 'root');
  return { dir, root, markerPath: path.join(root, SCREENSHOT_FIXTURE_MARKER_NAME) };
}

test('the ownership marker is a hidden file inside the pinned root', () => {
  assert.equal(SCREENSHOT_FIXTURE_MARKER_NAME, '.aps-screenshots-fixture');
  assert.equal(
    SCREENSHOT_FIXTURE_MARKER,
    '/tmp/aps-screenshots-demo/.aps-screenshots-fixture',
  );
  assert.equal(path.dirname(SCREENSHOT_FIXTURE_MARKER), SCREENSHOT_FIXTURE_ROOT);
  assert.equal(SCREENSHOT_FIXTURE_MARKER_TOOL, 'scripts/screenshots.mjs');
  assert.equal(SCREENSHOT_FIXTURE_MARKER_VERSION, 1);
  assert.deepEqual(JSON.parse(fixtureMarkerPayload()), {
    tool: 'scripts/screenshots.mjs',
    version: 1,
  });
});

test('only the exact marker tool and version are valid', () => {
  assert.equal(isValidFixtureMarker(fixtureMarkerPayload()), true);
  assert.equal(
    isValidFixtureMarker(' { "version": 1, "tool": "scripts/screenshots.mjs", "extra": true }\n'),
    true,
  );
  for (const raw of [
    null,
    '',
    '{',
    '[]',
    '"scripts/screenshots.mjs"',
    JSON.stringify({ tool: 'scripts/screenshots.mjs' }),
    JSON.stringify({ version: 1 }),
    JSON.stringify({ tool: 'other-tool', version: 1 }),
    JSON.stringify({ tool: 'scripts/screenshots.mjs', version: 2 }),
    JSON.stringify({ tool: 'scripts/screenshots.mjs', version: '1' }),
  ]) {
    assert.equal(isValidFixtureMarker(raw), false, String(raw));
  }
});

test('a missing root, an empty root, and a marked root are safe to claim', () => {
  assert.deepEqual(classifyFixtureRoot({ rootKind: 'missing' }), {
    ok: true,
    state: 'missing',
  });
  assert.deepEqual(classifyFixtureRoot({ rootKind: 'directory', entries: [] }), {
    ok: true,
    state: 'empty',
  });
  assert.deepEqual(
    classifyFixtureRoot({
      rootKind: 'directory',
      entries: [SCREENSHOT_FIXTURE_MARKER_NAME, 'plugins'],
      markerKind: 'file',
      markerRaw: fixtureMarkerPayload(),
    }),
    { ok: true, state: 'owned' },
  );
});

test('a non-empty unmarked root and every invalid marker shape are refused', () => {
  assert.deepEqual(
    classifyFixtureRoot({ rootKind: 'directory', entries: ['notes.txt'] }),
    { ok: false, state: 'refused', reason: 'unowned' },
  );
  for (const markerKind of ['file', 'other']) {
    assert.deepEqual(
      classifyFixtureRoot({
        rootKind: 'directory',
        entries: [SCREENSHOT_FIXTURE_MARKER_NAME],
        markerKind,
        markerRaw: '{"tool":"scripts/screenshots.mjs"}',
      }),
      { ok: false, state: 'refused', reason: 'invalid-marker' },
      markerKind,
    );
  }
  assert.deepEqual(
    classifyFixtureRoot({
      rootKind: 'directory',
      entries: [SCREENSHOT_FIXTURE_MARKER_NAME],
      markerKind: 'symlink',
    }),
    { ok: false, state: 'refused', reason: 'symlink-marker' },
  );
  assert.deepEqual(
    classifyFixtureRoot({
      rootKind: 'directory',
      entries: [SCREENSHOT_FIXTURE_MARKER_NAME],
      markerKind: 'unreadable',
    }),
    { ok: false, state: 'refused', reason: 'unreadable-marker' },
  );
});

test('a symlink, non-directory, or unreadable root is refused without following it', () => {
  assert.deepEqual(classifyFixtureRoot({ rootKind: 'symlink' }), {
    ok: false,
    state: 'refused',
    reason: 'symlink-root',
  });
  for (const rootKind of ['file', 'other']) {
    assert.deepEqual(classifyFixtureRoot({ rootKind }), {
      ok: false,
      state: 'refused',
      reason: 'not-directory',
    });
  }
  assert.deepEqual(classifyFixtureRoot({ rootKind: 'unreadable' }), {
    ok: false,
    state: 'refused',
    reason: 'unreadable-root',
  });
});

test('refusal lines name both paths, the reason, and the manual recovery', () => {
  const lines = formatFixtureRootRefusalLines({
    root: '/fake/root',
    markerPath: '/fake/root/.aps-screenshots-fixture',
    reason: 'unowned',
  });
  const text = lines.join('\n');

  assert.match(text, /refusing to use the pinned screenshot fixture root/);
  assert.match(text, /root: \/fake\/root/);
  assert.match(text, /marker: \/fake\/root\/\.aps-screenshots-fixture/);
  assert.match(text, /not empty and has no valid ownership marker/);
  assert.match(text, /left this path untouched/);
  assert.match(text, /move or delete it manually/);

  const failed = formatFixtureRootRefusalLines({
    root: '/fake/root',
    markerPath: '/fake/root/.aps-screenshots-fixture',
    reason: 'claim-failed',
    error: 'disk full',
  }).join('\n');
  assert.match(failed, /could not be claimed: disk full/);
  assert.match(failed, /remove any partial claim/);
  assert.doesNotMatch(failed, /left this path untouched/);
});

test('inspect reads a missing root, marker, and stale fixture without mutation', (t) => {
  const { dir, root, markerPath } = tempRoot(t);

  assert.deepEqual(inspectFixtureRoot({ root, markerPath }), { ok: true, state: 'missing' });

  mkdirSync(root);
  assert.deepEqual(inspectFixtureRoot({ root, markerPath }), { ok: true, state: 'empty' });

  writeFileSync(markerPath, fixtureMarkerPayload());
  writeFileSync(path.join(root, 'stale.txt'), 'old');
  assert.deepEqual(inspectFixtureRoot({ root, markerPath }), { ok: true, state: 'owned' });
  assert.equal(existsSync(path.join(root, 'stale.txt')), true, 'inspect must not remove stale data');
  assert.equal(existsSync(path.join(dir, 'root')), true);
});

test('inspect refuses an unowned root, a symlink root, and a symlink marker', (t) => {
  const unowned = tempRoot(t);
  mkdirSync(unowned.root);
  writeFileSync(path.join(unowned.root, 'keep.txt'), 'keep');
  assert.deepEqual(inspectFixtureRoot({ root: unowned.root, markerPath: unowned.markerPath }), {
    ok: false,
    state: 'refused',
    reason: 'unowned',
  });

  const linked = tempRoot(t);
  const target = path.join(linked.dir, 'target');
  mkdirSync(target);
  writeFileSync(path.join(target, 'keep.txt'), 'keep');
  symlinkSync(target, linked.root);
  assert.deepEqual(inspectFixtureRoot({ root: linked.root, markerPath: linked.markerPath }), {
    ok: false,
    state: 'refused',
    reason: 'symlink-root',
  });
  assert.equal(existsSync(path.join(target, 'keep.txt')), true);

  const markerLink = tempRoot(t);
  mkdirSync(markerLink.root);
  writeFileSync(path.join(markerLink.dir, 'outside'), fixtureMarkerPayload());
  symlinkSync(path.join(markerLink.dir, 'outside'), markerLink.markerPath);
  assert.deepEqual(
    inspectFixtureRoot({ root: markerLink.root, markerPath: markerLink.markerPath }),
    { ok: false, state: 'refused', reason: 'symlink-marker' },
  );
  assert.equal(existsSync(path.join(markerLink.dir, 'outside')), true);
});

test('claim creates a missing root with its marker', (t) => {
  const { root, markerPath } = tempRoot(t);
  const result = claimFixtureRoot({ root, markerPath });

  assert.equal(result.ok, true);
  assert.equal(result.state, 'missing');
  assert.equal(existsSync(root), true);
  assert.equal(isValidFixtureMarker(readFileSync(markerPath, 'utf8')), true);
});

test('claim marks an empty directory without replacing it', (t) => {
  const { dir, root, markerPath } = tempRoot(t);
  mkdirSync(root);
  const before = nodeFs.lstatSync(root).ino;
  const result = claimFixtureRoot({ root, markerPath });

  assert.equal(result.ok, true);
  assert.equal(result.state, 'empty');
  assert.equal(nodeFs.lstatSync(root).ino, before, 'the existing empty directory must be kept');
  assert.equal(isValidFixtureMarker(readFileSync(markerPath, 'utf8')), true);
  assert.deepEqual(nodeFs.readdirSync(root), [SCREENSHOT_FIXTURE_MARKER_NAME]);
  assert.equal(existsSync(path.join(dir, 'root')), true);
});

test('claim removes and recreates only a valid-marker stale root', (t) => {
  const { root, markerPath } = tempRoot(t);
  mkdirSync(path.join(root, 'plugins'), { recursive: true });
  writeFileSync(path.join(root, 'plugins', 'old.txt'), 'old');
  writeFileSync(markerPath, fixtureMarkerPayload());

  const result = claimFixtureRoot({ root, markerPath });

  assert.equal(result.ok, true);
  assert.equal(result.state, 'owned');
  assert.equal(existsSync(path.join(root, 'plugins', 'old.txt')), false);
  assert.equal(isValidFixtureMarker(readFileSync(markerPath, 'utf8')), true);
});

test('claim leaves an unowned non-empty directory and its contents untouched', (t) => {
  const { root, markerPath } = tempRoot(t);
  mkdirSync(root);
  writeFileSync(path.join(root, 'notes.txt'), 'not a fixture');
  const before = readFileSync(path.join(root, 'notes.txt'), 'utf8');

  const result = claimFixtureRoot({ root, markerPath });

  assert.equal(result.ok, false);
  assert.equal(result.reason, 'unowned');
  assert.equal(readFileSync(path.join(root, 'notes.txt'), 'utf8'), before);
  assert.equal(existsSync(markerPath), false);
});

test('claim refuses a malformed marker and a symlink root without changing them', (t) => {
  const malformed = tempRoot(t);
  mkdirSync(malformed.root);
  writeFileSync(malformed.markerPath, '{broken');
  const result = claimFixtureRoot({ root: malformed.root, markerPath: malformed.markerPath });
  assert.equal(result.ok, false);
  assert.equal(result.reason, 'invalid-marker');
  assert.equal(readFileSync(malformed.markerPath, 'utf8'), '{broken');

  const linked = tempRoot(t);
  const target = path.join(linked.dir, 'target');
  mkdirSync(target);
  writeFileSync(path.join(target, 'keep.txt'), 'keep');
  symlinkSync(target, linked.root);
  const refused = claimFixtureRoot({ root: linked.root, markerPath: linked.markerPath });
  assert.equal(refused.ok, false);
  assert.equal(refused.reason, 'symlink-root');
  assert.equal(readFileSync(path.join(target, 'keep.txt'), 'utf8'), 'keep');
  assert.equal(nodeFs.lstatSync(linked.root).isSymbolicLink(), true);
});

test('a failed marker write rolls back only what the claim created', (t) => {
  const missing = tempRoot(t);
  const fs = {
    ...nodeFs,
    writeFileSync(target, data, options) {
      nodeFs.writeFileSync(target, data, options);
      throw new Error('simulated marker failure');
    },
  };
  const created = claimFixtureRoot({ root: missing.root, markerPath: missing.markerPath, fs });
  assert.equal(created.ok, false);
  assert.equal(created.reason, 'claim-failed');
  assert.match(created.error, /simulated marker failure/);
  assert.equal(existsSync(missing.root), false, 'a root created by the failed claim is removed');
  assert.equal(existsSync(missing.markerPath), false);

  const empty = tempRoot(t);
  mkdirSync(empty.root);
  const claimed = claimFixtureRoot({ root: empty.root, markerPath: empty.markerPath, fs });
  assert.equal(claimed.ok, false);
  assert.equal(existsSync(empty.root), true, 'a pre-existing empty directory is kept');
  assert.equal(existsSync(empty.markerPath), false, 'the partial marker is removed');
  assert.deepEqual(nodeFs.readdirSync(empty.root), []);
});

test('the refusal reason is a readable sentence for reclaim logs', () => {
  assert.match(describeFixtureRootReason({ reason: 'unowned' }), /no valid ownership marker/);
  assert.match(
    describeFixtureRootReason({ reason: 'invalid-marker', error: 'EACCES' }),
    /not a regular valid marker file: EACCES/,
  );
});
