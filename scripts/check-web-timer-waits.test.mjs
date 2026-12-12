// Offline guards for scripts/check-web-timer-waits.mjs. The fixture sources are
// parsed with the same per-file TypeScript API as the real tree, so comments,
// strings, regexes, and TSX are exercised without needing a browser or Vitest.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  formatViolation,
  parseArgs,
  scanRepo,
  scanSource,
  UsageError,
} from './check-web-timer-waits.mjs';

const repoRoot = path.resolve(fileURLToPath(new URL('..', import.meta.url)));
const script = path.join(repoRoot, 'scripts', 'check-web-timer-waits.mjs');

function source(...lines) {
  return lines.join('\n');
}

function lineOf(text, needle) {
  const index = text.indexOf(needle);
  assert.ok(index >= 0, `fixture must contain ${needle}`);
  return text.slice(0, index).split('\n').length;
}

function runCli(args) {
  return spawnSync(process.execPath, [script, ...args], {
    cwd: repoRoot,
    encoding: 'utf8',
  });
}

let tempRoot;

before(() => {
  tempRoot = mkdtempSync(path.join(os.tmpdir(), 'aps-web-timer-waits-'));
});

after(() => {
  rmSync(tempRoot, { recursive: true, force: true });
});

function writeFixture(root, name, text) {
  const file = path.join(root, 'src', 'web', 'src', name);
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, text);
}

test('reports waitFor and findBy calls after fake timers', () => {
  const text = source(
    "import { screen, waitFor, within } from '@testing-library/react';",
    "import { it, vi } from 'vitest';",
    "it('bad', async () => {",
    '  vi.useFakeTimers();',
    "  await waitFor(() => expect(screen.getByText('x')).toBeTruthy());",
    "  await screen.findByRole('button');",
    "  await within(el).findAllByText('x');",
    '  const { findByText } = screen;',
    "  await findByText('x');",
    '});',
  );

  const violations = scanSource('bad.test.tsx', text);

  assert.deepEqual(
    violations.map(({ line, call }) => ({ line, call })),
    [
      { line: lineOf(text, 'await waitFor('), call: 'waitFor' },
      { line: lineOf(text, 'await screen.findByRole('), call: 'findByRole' },
      { line: lineOf(text, 'await within(el).findAllByText('), call: 'findAllByText' },
      { line: lineOf(text, 'await findByText('), call: 'findByText' },
    ],
  );
});

test('allows waitForUi, vi.waitFor, pre-install waits, post-restore waits, and other cases', () => {
  const text = source(
    "import { screen, waitFor } from '@testing-library/react';",
    "import { it, vi } from 'vitest';",
    "import { waitForUi } from './test/waitFor';",
    "it('safe waits', async () => {",
    '  vi.useFakeTimers();',
    "  await waitForUi(() => expect(screen.getByText('x')).toBeTruthy());",
    "  await vi.waitFor(() => expect(screen.getByText('x')).toBeTruthy());",
    '});',
    "it('waits before install', async () => {",
    "  await waitFor(() => expect(screen.getByText('x')).toBeTruthy());",
    '  vi.useFakeTimers();',
    '});',
    "it('waits after restore', async () => {",
    '  vi.useFakeTimers();',
    '  vi.useRealTimers();',
    "  await screen.findByText('x');",
    '});',
    "it('real timers', async () => {",
    "  await waitFor(() => expect(screen.getByText('x')).toBeTruthy());",
    '});',
  );

  assert.deepEqual(scanSource('safe.test.tsx', text), []);
});

test('only reports the fake-timer case in a file with multiple cases', () => {
  const text = source(
    "import { screen, waitFor } from '@testing-library/react';",
    "import { it, vi } from 'vitest';",
    "it('real timers first', async () => {",
    "  await waitFor(() => expect(screen.getByText('real')).toBeTruthy());",
    '});',
    "it('fake timers second', async () => {",
    '  vi.useFakeTimers();',
    "  await waitFor(() => expect(screen.getByText('fake')).toBeTruthy());",
    '});',
  );

  assert.deepEqual(
    scanSource('mixed.test.tsx', text).map(({ line }) => line),
    [lineOf(text, "await waitFor(() => expect(screen.getByText('fake')).toBeTruthy())")],
  );
});

test('honors the allowlist on the call line and the preceding comment-only line', () => {
  const text = source(
    "import { screen, waitFor } from '@testing-library/react';",
    "import { it, vi } from 'vitest';",
    "it('allowed same line', async () => {",
    '  vi.useFakeTimers();',
    "  await waitFor(() => expect(screen.getByText('x')).toBeTruthy()); // aps-allow-real-timer-wait: non-faked interval",
    '});',
    "it('allowed above', async () => {",
    '  vi.useFakeTimers();',
    '  // aps-allow-real-timer-wait: the faked clock is not used by this wait',
    '  await screen.findByText(\'x\');',
    '});',
  );

  assert.deepEqual(scanSource('allowed.test.tsx', text), []);
});

test('requires a non-empty reason in the allowlist marker', () => {
  const text = source(
    "import { screen, waitFor } from '@testing-library/react';",
    "import { it, vi } from 'vitest';",
    "it('missing reason', async () => {",
    '  vi.useFakeTimers();',
    "  await waitFor(() => expect(screen.getByText('x')).toBeTruthy()); // aps-allow-real-timer-wait:",
    '});',
  );

  assert.equal(scanSource('missing-reason.test.tsx', text).length, 1);
});

test('ignores decoys in comments, strings, templates, regexes, and JSX text', () => {
  const text = source(
    "import { screen } from '@testing-library/react';",
    "import { it, vi } from 'vitest';",
    '// vi.useFakeTimers();',
    "const commentText = 'vi.useFakeTimers(); waitFor(';",
    'const templateText = `waitFor( ${value} )`;',
    'const pattern = /vi\\.useFakeTimers\\(|waitFor\\(/;',
    "it('decoys', async () => {",
    '  vi.useFakeTimers();',
    '  const node = <p>waitFor( is not a call</p>;',
    '  expect(node).toBeTruthy();',
    '});',
  );

  assert.deepEqual(scanSource('decoys.test.tsx', text), []);
});

test('handles it.each, test.concurrent, and hook-level installs', () => {
  const each = source(
    "import { screen, waitFor } from '@testing-library/react';",
    "import { it, vi } from 'vitest';",
    "it.each([1, 2])('case %i', async (value) => {",
    '  vi.useFakeTimers();',
    "  await waitFor(() => expect(screen.getByText(String(value))).toBeTruthy());",
    '});',
  );
  assert.equal(scanSource('each.test.tsx', each).length, 1);

  const concurrent = source(
    "import { screen, waitFor } from '@testing-library/react';",
    "import { test, vi } from 'vitest';",
    "test.concurrent('parallel case', async () => {",
    '  vi.useFakeTimers();',
    "  await waitFor(() => expect(screen.getByText('x')).toBeTruthy());",
    '});',
  );
  assert.equal(scanSource('concurrent.test.tsx', concurrent).length, 1);

  const hook = source(
    "import { screen, waitFor } from '@testing-library/react';",
    "import { beforeEach, describe, it, vi } from 'vitest';",
    "import { waitForUi } from './test/waitFor';",
    "describe('hooked', () => {",
    '  beforeEach(() => {',
    '    vi.useFakeTimers();',
    '  });',
    "  it('bad wait', async () => {",
    "    await waitFor(() => expect(screen.getByText('bad')).toBeTruthy());",
    '  });',
    "  it('safe wait', async () => {",
    "    await waitForUi(() => expect(screen.getByText('safe')).toBeTruthy());",
    '  });',
    '});',
    "describe('clean sibling', () => {",
    "  it('real wait', async () => {",
    "    await waitFor(() => expect(screen.getByText('clean')).toBeTruthy());",
    '  });',
    '});',
  );
  assert.deepEqual(
    scanSource('hook.test.tsx', hook).map(({ line }) => line),
    [lineOf(hook, "await waitFor(() => expect(screen.getByText('bad'))")],
  );
});

test('the CLI reports file:line and exits non-zero, and stays quiet on a clean root', () => {
  const badRoot = mkdtempSync(path.join(tempRoot, 'bad-'));
  try {
    writeFixture(
      badRoot,
      'bad.test.tsx',
      source(
        "import { screen, waitFor } from '@testing-library/react';",
        "import { it, vi } from 'vitest';",
        "it('bad', async () => {",
        '  vi.useFakeTimers();',
        "  await waitFor(() => expect(screen.getByText('x')).toBeTruthy());",
        '});',
      ),
    );

    const failed = runCli(['--root', badRoot]);
    assert.equal(failed.status, 1);
    assert.equal(failed.stdout, '');
    assert.match(
      failed.stderr,
      /src\/web\/src\/bad\.test\.tsx:5: Testing Library waitFor\(\) after vi\.useFakeTimers\(\)/,
    );
    assert.match(failed.stderr, /waitForUi/);

    rmSync(path.join(badRoot, 'src'), { recursive: true, force: true });
    writeFixture(
      badRoot,
      'clean.test.tsx',
      source(
        "import { screen } from '@testing-library/react';",
        "import { it, vi } from 'vitest';",
        "import { waitForUi } from './test/waitFor';",
        "it('clean', async () => {",
        '  vi.useFakeTimers();',
        "  await waitForUi(() => expect(screen.getByText('x')).toBeTruthy());",
        '});',
      ),
    );

    const clean = runCli(['--root', badRoot]);
    assert.equal(clean.status, 0);
    assert.equal(clean.stdout, '');
    assert.equal(clean.stderr, '');

    const help = runCli(['--help']);
    assert.equal(help.status, 0);
    assert.match(help.stdout, /Usage: node scripts\/check-web-timer-waits\.mjs/);

    const missing = runCli(['--root', path.join(badRoot, 'missing')]);
    assert.equal(missing.status, 2);
    assert.match(missing.stderr, /check-web-timer-waits:/);
  } finally {
    rmSync(badRoot, { recursive: true, force: true });
  }
});

test('the current tree is clean and the npm/lint wiring is present', () => {
  assert.deepEqual(scanRepo(repoRoot), []);

  const packageJson = JSON.parse(readFileSync(path.join(repoRoot, 'package.json'), 'utf8'));
  assert.equal(
    packageJson.scripts['check:web-timer-waits'],
    'node scripts/check-web-timer-waits.mjs',
  );
  assert.match(
    packageJson.scripts.lint ?? '',
    /npm run --silent check:web-timer-waits/,
    'npm run lint must invoke the guard so the existing CI lint step covers it',
  );

  const template = readFileSync(path.join(repoRoot, 'deploy/ci-workflow.yml'), 'utf8');
  const published = readFileSync(
    path.join(repoRoot, '.github/workflows/ci.yml'),
    'utf8',
  );
  assert.equal(published, template);
});

test('parseArgs and formatViolation expose the CLI contract', () => {
  assert.deepEqual(parseArgs([]), { root: repoRoot, help: false });
  assert.deepEqual(parseArgs(['--root', '/tmp/example']), {
    root: '/tmp/example',
    help: false,
  });
  assert.throws(() => parseArgs(['--nope']), UsageError);
  assert.throws(() => parseArgs(['--root']), UsageError);
  assert.throws(() => parseArgs(['extra']), UsageError);

  assert.equal(
    formatViolation({ file: 'src/web/src/A.test.tsx', line: 12, call: 'findByRole' }),
    'src/web/src/A.test.tsx:12: Testing Library findByRole() after vi.useFakeTimers(); ' +
      'use waitForUi() from src/web/src/test/waitFor.ts or add ' +
      '// aps-allow-real-timer-wait: <reason>',
  );
});
