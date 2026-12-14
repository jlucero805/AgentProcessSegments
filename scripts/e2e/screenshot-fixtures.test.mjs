import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  SCREENSHOT_FIXTURE_LOCK,
  SCREENSHOT_FIXTURE_PATHS,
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
