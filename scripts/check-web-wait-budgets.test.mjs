// Offline guards for scripts/check-web-wait-budgets.mjs. The fixture sources are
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
} from './check-web-wait-budgets.mjs';

const repoRoot = path.resolve(fileURLToPath(new URL('..', import.meta.url)));
const script = path.join(repoRoot, 'scripts', 'check-web-wait-budgets.mjs');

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
  tempRoot = mkdtempSync(path.join(os.tmpdir(), 'aps-web-wait-budgets-'));
});

after(() => {
  rmSync(tempRoot, { recursive: true, force: true });
});

function writeFixture(root, name, text) {
  const file = path.join(root, 'src', 'web', 'src', name);
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, text);
}

test('reports waits at or above their case timeout and accepts the safe ones', () => {
  const text = source(
    "import { screen, waitFor } from '@testing-library/react';",
    "import { it } from 'vitest';",
    "import { waitForUi } from './test/waitFor';",
    "it('ten in thirty', async () => {",
    "  await waitFor(() => expect(screen.getByText('ten-thirty')).toBeTruthy(), { timeout: 10_000 });",
    '}, 30_000);',
    "it('ten in default', async () => {",
    "  await waitFor(() => expect(screen.getByText('ten-default')).toBeTruthy(), { timeout: 10_000 });",
    '});',
    "it('five in five', async () => {",
    "  await waitFor(() => expect(screen.getByText('five-five')).toBeTruthy(), { timeout: 5_000 });",
    '}, 5_000);',
    "it('implicit in five', async () => {",
    "  await screen.findByText('implicit');",
    '}, 5_000);',
    "it('ui default', async () => {",
    "  await waitForUi(() => expect(screen.getByText('ui-default')).toBeTruthy());",
    '});',
    "it('ui six in five', async () => {",
    "  await waitForUi(() => expect(screen.getByText('ui-six')).toBeTruthy(), { timeout: 6_000 });",
    '}, 5_000);',
  );

  const violations = scanSource('budgets.test.tsx', text);

  assert.deepEqual(
    violations.map(({ line, name, budget, containerBudget }) => ({
      line,
      name,
      budget,
      containerBudget,
    })),
    [
      {
        line: lineOf(text, "getByText('ten-default')"),
        name: 'ten in default',
        budget: 10_000,
        containerBudget: 5_000,
      },
      {
        line: lineOf(text, "getByText('five-five')"),
        name: 'five in five',
        budget: 5_000,
        containerBudget: 5_000,
      },
      {
        line: lineOf(text, "getByText('ui-six')"),
        name: 'ui six in five',
        budget: 6_000,
        containerBudget: 5_000,
      },
    ],
  );
});

test('resolves module-scope numeric consts on both sides', () => {
  const text = source(
    "import { screen, waitFor } from '@testing-library/react';",
    "import { it } from 'vitest';",
    'const CASE_TIMEOUT_MS = 30_000;',
    'const WAIT_TIMEOUT_MS = 10_000;',
    'const DEFAULT_TIMEOUT_MS = 5_000;',
    "it('const clean', async () => {",
    "  await waitFor(() => expect(screen.getByText('x')).toBeTruthy(), { timeout: WAIT_TIMEOUT_MS });",
    '}, CASE_TIMEOUT_MS);',
    "it('const bad', async () => {",
    "  await waitFor(() => expect(screen.getByText('x')).toBeTruthy(), { timeout: WAIT_TIMEOUT_MS });",
    '}, DEFAULT_TIMEOUT_MS);',
  );

  assert.deepEqual(
    scanSource('consts.test.tsx', text).map(({ name }) => name),
    ['const bad'],
  );
});

test('handles it.each outer calls and the case options-object form', () => {
  const text = source(
    "import { screen, waitFor } from '@testing-library/react';",
    "import { it } from 'vitest';",
    "it.each([1, 2])('each clean %i', async () => {",
    "  await waitFor(() => expect(screen.getByText('x')).toBeTruthy(), { timeout: 10_000 });",
    '}, 30_000);',
    "it.each([1])('each bad %i', async () => {",
    "  await waitFor(() => expect(screen.getByText('x')).toBeTruthy(), { timeout: 10_000 });",
    '});',
    "it('options clean', { timeout: 30_000 }, async () => {",
    "  await waitFor(() => expect(screen.getByText('x')).toBeTruthy(), { timeout: 10_000 });",
    '});',
    "it('options bad', { timeout: 5_000 }, async () => {",
    "  await waitFor(() => expect(screen.getByText('x')).toBeTruthy(), { timeout: 10_000 });",
    '});',
  );

  assert.deepEqual(
    scanSource('each.test.tsx', text).map(({ name, containerBudget }) => ({
      name,
      containerBudget,
    })),
    [
      { name: 'each bad %i', containerBudget: 5_000 },
      { name: 'options bad', containerBudget: 5_000 },
    ],
  );
});

test('attributes waits to the innermost case across nested describes', () => {
  const text = source(
    "import { screen, waitFor } from '@testing-library/react';",
    "import { describe, it } from 'vitest';",
    "describe('outer', () => {",
    "  it('nested clean', async () => {",
    "    await waitFor(() => expect(screen.getByText('nested-clean')).toBeTruthy(), { timeout: 10_000 });",
    '  }, 30_000);',
    "  it('nested bad', async () => {",
    "    await waitFor(() => expect(screen.getByText('nested-bad')).toBeTruthy(), { timeout: 10_000 });",
    '  });',
    '});',
    "it('sibling bad', async () => {",
    "  await waitFor(() => expect(screen.getByText('sibling-bad')).toBeTruthy(), { timeout: 10_000 });",
    '});',
  );

  assert.deepEqual(
    scanSource('nested.test.tsx', text).map(({ name, line }) => ({ name, line })),
    [
      { name: 'nested bad', line: lineOf(text, "getByText('nested-bad')") },
      { name: 'sibling bad', line: lineOf(text, "getByText('sibling-bad')") },
    ],
  );
});

test('uses the 10 s hook default unless the hook has its own budget', () => {
  const text = source(
    "import { screen, waitFor } from '@testing-library/react';",
    "import { beforeEach, describe, it } from 'vitest';",
    "describe('hooked', () => {",
    '  beforeEach(async () => {',
    "    await waitFor(() => expect(screen.getByText('slow')).toBeTruthy(), { timeout: 10_000 });",
    '  });',
    '  beforeEach(async () => {',
    "    await waitFor(() => expect(screen.getByText('safe')).toBeTruthy(), { timeout: 10_000 });",
    '  }, 30_000);',
    "  it('case', async () => {",
    "    expect(screen.getByText('case')).toBeTruthy();",
    '  });',
    '});',
  );

  const violations = scanSource('hooks.test.tsx', text);
  assert.deepEqual(
    violations.map(({ name, budget, containerBudget }) => ({ name, budget, containerBudget })),
    [{ name: 'beforeEach', budget: 10_000, containerBudget: 10_000 }],
  );
  assert.equal(violations[0].line, lineOf(text, "await waitFor(() => expect(screen.getByText('slow'))"));
});

test('ignores unrelated timeout options and waits outside a case', () => {
  const text = source(
    "import { screen, waitFor } from '@testing-library/react';",
    "import { it } from 'vitest';",
    'async function helper() {',
    "  await waitFor(() => expect(screen.getByText('helper')).toBeTruthy(), { timeout: 10_000 });",
    '}',
    "it('unrelated options', async () => {",
    "  await fetch('/api', { timeout: 30_000 });",
    "  await waitFor(() => expect(screen.getByText('x')).toBeTruthy());",
    "  await helper();",
    '}, 5_000);',
  );

  assert.deepEqual(scanSource('ignored.test.tsx', text), []);
});

test('skips an options variable instead of guessing its timeout', () => {
  const text = source(
    "import { screen, waitFor } from '@testing-library/react';",
    "import { it } from 'vitest';",
    'const OPTIONS = { timeout: 10_000 };',
    "it('options variable', async () => {",
    "  await waitFor(() => expect(screen.getByText('x')).toBeTruthy(), OPTIONS);",
    '}, 500);',
  );

  assert.deepEqual(scanSource('options-variable.test.tsx', text), []);
});

test('the CLI reports file:line and exits non-zero, and stays quiet on a clean root', () => {
  const fixtureRoot = mkdtempSync(path.join(tempRoot, 'cli-'));
  try {
    writeFixture(
      fixtureRoot,
      'bad.test.tsx',
      source(
        "import { screen, waitFor } from '@testing-library/react';",
        "import { it } from 'vitest';",
        "it('bad', async () => {",
        "  await waitFor(() => expect(screen.getByText('x')).toBeTruthy(), { timeout: 10_000 });",
        '});',
      ),
    );

    const failed = runCli(['--root', fixtureRoot]);
    assert.equal(failed.status, 1);
    assert.equal(failed.stdout, '');
    assert.match(
      failed.stderr,
      /src\/web\/src\/bad\.test\.tsx:4: "bad": wait timeout 10000 ms is not below the case timeout 5000 ms/,
    );

    rmSync(path.join(fixtureRoot, 'src'), { recursive: true, force: true });
    writeFixture(
      fixtureRoot,
      'clean.test.tsx',
      source(
        "import { screen, waitFor } from '@testing-library/react';",
        "import { it } from 'vitest';",
        "it('clean', async () => {",
        "  await waitFor(() => expect(screen.getByText('x')).toBeTruthy(), { timeout: 10_000 });",
        '}, 30_000);',
      ),
    );

    const clean = runCli(['--root', fixtureRoot]);
    assert.equal(clean.status, 0);
    assert.equal(clean.stdout, '');
    assert.equal(clean.stderr, '');

    const help = runCli(['--help']);
    assert.equal(help.status, 0);
    assert.match(help.stdout, /Usage: node scripts\/check-web-wait-budgets\.mjs/);

    const missing = runCli(['--root', path.join(fixtureRoot, 'missing')]);
    assert.equal(missing.status, 2);
    assert.match(missing.stderr, /check-web-wait-budgets:/);
  } finally {
    rmSync(fixtureRoot, { recursive: true, force: true });
  }
});

test('the current tree is clean and the npm/lint wiring is present', () => {
  assert.deepEqual(scanRepo(repoRoot), []);

  const packageJson = JSON.parse(readFileSync(path.join(repoRoot, 'package.json'), 'utf8'));
  assert.equal(
    packageJson.scripts['check:web-wait-budgets'],
    'node scripts/check-web-wait-budgets.mjs',
  );
  assert.match(
    packageJson.scripts.lint ?? '',
    /npm run --silent check:web-wait-budgets/,
    'npm run lint must invoke the guard so the existing CI lint step covers it',
  );

  const waitFor = readFileSync(
    path.join(repoRoot, 'src', 'web', 'src', 'test', 'waitFor.ts'),
    'utf8',
  );
  assert.match(
    waitFor,
    /const DEFAULT_TIMEOUT_MS = 3_000;/,
    'the waitForUi default is part of the guard contract',
  );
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
    formatViolation({
      file: 'src/web/src/A.test.tsx',
      line: 12,
      name: 'slow case',
      budget: 10_000,
      containerBudget: 5_000,
    }),
    'src/web/src/A.test.tsx:12: "slow case": wait timeout 10000 ms is not below ' +
      'the case timeout 5000 ms',
  );
});
