// Offline guards for scripts/check-web-wait-budgets.mjs. The fixture sources are
// parsed with the same per-file TypeScript API as the real tree, so comments,
// strings, regexes, and TSX are exercised without needing a browser or Vitest.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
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
import { testTmpDir } from './test-tmp.mjs';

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
  tempRoot = testTmpDir('aps-web-wait-budgets-');
});

after(() => {
  rmSync(tempRoot, { recursive: true, force: true });
});

function writeFixture(root, name, text) {
  const file = path.join(root, 'src', 'web', 'src', name);
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, text);
}

test('reports every recognized wait form when its budget meets or exceeds the case', () => {
  const text = source(
    "it('budget traps', async () => {",
    '  await waitFor(() => expect(true).toBe(true), { timeout: 10_000 });',
    "  await findByText('x', undefined, { timeout: 10_000 });",
    "  await findAllByText('x', undefined, { timeout: 10_000 });",
    "  await screen.findByRole('button', undefined, { timeout: 10_000 });",
    "  await within(el).findByText('x', undefined, { timeout: 10_000 });",
    "  await within(el).findByRole('button', { name: 'Open' }, { timeout: 10_000 });",
    "  await card.findByText('x', undefined, { timeout: 10_000 });",
    '  await waitForUi(() => expect(true).toBe(true), { timeout: 10_000 });',
    '  await waitForElementToBeRemoved(() => el, { timeout: 10_000 });',
    '  await vi.waitFor(() => expect(true).toBe(true), { timeout: 10_000 });',
    '});',
  );

  const violations = scanSource('fixture.test.tsx', text);

  assert.deepEqual(
    violations.map(({ line }) => line),
    [
      lineOf(text, 'await waitFor('),
      lineOf(text, 'await findByText('),
      lineOf(text, 'await findAllByText('),
      lineOf(text, 'await screen.findByRole('),
      lineOf(text, 'await within(el).findByText('),
      lineOf(text, 'await within(el).findByRole('),
      lineOf(text, 'await card.findByText('),
      lineOf(text, 'await waitForUi('),
      lineOf(text, 'await waitForElementToBeRemoved('),
      lineOf(text, 'await vi.waitFor('),
    ],
  );
  assert.ok(
    violations.every(
      ({ name, waitTimeout, timeout }) =>
        name === 'budget traps' && waitTimeout === 10_000 && timeout === 5_000,
    ),
  );
});

test('leaves default and explicit below-budget waits alone', () => {
  const text = source(
    "it('default case', async () => {",
    '  await waitFor(() => expect(true).toBe(true));',
    '  await waitForUi(() => expect(true).toBe(true));',
    "  await screen.findByText('x');",
    '});',
    "it('explicit case', async () => {",
    '  await waitFor(() => expect(true).toBe(true), { timeout: 10_000 });',
    '}, 30_000);',
  );

  assert.deepEqual(scanSource('clean.test.tsx', text), []);
});

test('treats a budget equal to the case timeout as a violation', () => {
  const text = source(
    "it('equal case default', async () => {",
    '  await waitFor(() => expect(true).toBe(true), { timeout: 5_000 });',
    '});',
    "it('below case default', async () => {",
    '  await waitFor(() => expect(true).toBe(true), { timeout: 4_999 });',
    '});',
    "it('equal case explicit', async () => {",
    '  await waitFor(() => expect(true).toBe(true), { timeout: 30_000 });',
    '}, 30_000);',
    "it('below case explicit', async () => {",
    '  await waitFor(() => expect(true).toBe(true), { timeout: 29_999 });',
    '}, 30_000);',
  );

  assert.deepEqual(
    scanSource('boundary.test.tsx', text).map(({ name, waitTimeout, timeout }) => ({
      name,
      waitTimeout,
      timeout,
    })),
    [
      { name: 'equal case default', waitTimeout: 5_000, timeout: 5_000 },
      { name: 'equal case explicit', waitTimeout: 30_000, timeout: 30_000 },
    ],
  );
});

test('uses the 10 s hook default and a hook explicit timeout', () => {
  const text = source(
    'beforeEach(async () => {',
    '  await waitFor(() => expect(true).toBe(true), { timeout: 10_000 });',
    '});',
    'afterEach(async () => {',
    '  await waitFor(() => expect(true).toBe(true), { timeout: 9_999 });',
    '});',
    'beforeAll(async () => {',
    '  await waitFor(() => expect(true).toBe(true), { timeout: 10_000 });',
    '}, 12_000);',
    'afterAll(async () => {',
    '  await waitFor(() => expect(true).toBe(true), { timeout: 10_000 });',
    '}, 10_000);',
  );

  assert.deepEqual(
    scanSource('hooks.test.tsx', text).map(({ name, waitTimeout, timeout }) => ({
      name,
      waitTimeout,
      timeout,
    })),
    [
      { name: 'beforeEach', waitTimeout: 10_000, timeout: 10_000 },
      { name: 'afterAll', waitTimeout: 10_000, timeout: 10_000 },
    ],
  );
});

test('resolves module-scope consts, underscored literals, and trivial wrappers', () => {
  const text = source(
    'const CASE_TIMEOUT = 30_000;',
    'const WAIT_TIMEOUT = 10_000;',
    'const WRAPPED_TIMEOUT = (20_000 as const);',
    "it('clean consts', async () => {",
    '  await waitFor(() => expect(true).toBe(true), { timeout: WAIT_TIMEOUT });',
    '}, CASE_TIMEOUT);',
    "it('bad consts', async () => {",
    '  await waitFor(() => expect(true).toBe(true), { timeout: CASE_TIMEOUT });',
    '}, WAIT_TIMEOUT);',
    "it('wrapped consts', async () => {",
    '  await waitFor(() => expect(true).toBe(true), { timeout: WAIT_TIMEOUT });',
    '}, WRAPPED_TIMEOUT);',
  );

  assert.deepEqual(
    scanSource('consts.test.tsx', text).map(({ name, waitTimeout, timeout }) => ({
      name,
      waitTimeout,
      timeout,
    })),
    [{ name: 'bad consts', waitTimeout: 30_000, timeout: 10_000 }],
  );
});

test('handles it.each, options-object case timeouts, and test.concurrent', () => {
  const text = source(
    "it.each([1, 2])('each clean %i', async () => {",
    '  await waitFor(() => expect(true).toBe(true), { timeout: 10_000 });',
    '}, 30_000);',
    "it.each([1, 2])('each bad %i', async () => {",
    '  await waitFor(() => expect(true).toBe(true), { timeout: 10_000 });',
    '});',
    "it('options clean', { timeout: 30_000 }, async () => {",
    '  await waitFor(() => expect(true).toBe(true), { timeout: 10_000 });',
    '});',
    "it('options bad', { timeout: 10_000 }, async () => {",
    '  await waitFor(() => expect(true).toBe(true), { timeout: 10_000 });',
    '});',
    "test.concurrent('concurrent bad', async () => {",
    '  await waitFor(() => expect(true).toBe(true), { timeout: 10_000 });',
    '});',
  );

  assert.deepEqual(
    scanSource('each.test.tsx', text).map(({ name, waitTimeout, timeout }) => ({
      name,
      waitTimeout,
      timeout,
    })),
    [
      { name: 'each bad %i', waitTimeout: 10_000, timeout: 5_000 },
      { name: 'options bad', waitTimeout: 10_000, timeout: 10_000 },
      { name: 'concurrent bad', waitTimeout: 10_000, timeout: 5_000 },
    ],
  );
});

test('attributes a nested case to its own timeout', () => {
  const text = source(
    "describe('outer', () => {",
    "  it('outer clean', async () => {",
    '    await waitFor(() => expect(true).toBe(true), { timeout: 10_000 });',
    '  }, 30_000);',
    "  describe('inner', () => {",
    "    it('inner bad', async () => {",
    '      await waitFor(() => expect(true).toBe(true), { timeout: 10_000 });',
    '    });',
    "    it('inner clean', async () => {",
    '      await waitFor(() => expect(true).toBe(true), { timeout: 4_000 });',
    '    });',
    '  });',
    '});',
  );

  assert.deepEqual(
    scanSource('nested.test.tsx', text).map(({ name, waitTimeout, timeout }) => ({
      name,
      waitTimeout,
      timeout,
    })),
    [{ name: 'inner bad', waitTimeout: 10_000, timeout: 5_000 }],
  );
});

test('skips a timeout that is present but not a literal or module const', () => {
  const text = source(
    "it('unresolved case', async () => {",
    '  await waitFor(() => expect(true).toBe(true), { timeout: 10_000 });',
    '}, IMPORTED_CASE);',
    "it('unresolved wait', async () => {",
    '  await waitFor(() => expect(true).toBe(true), { timeout: IMPORTED_WAIT });',
    '}, 500);',
    "it('local wait', async () => {",
    '  const localTimeout = 10_000;',
    '  await waitFor(() => expect(true).toBe(true), { timeout: localTimeout });',
    '}, 500);',
    "it('resolved small case', async () => {",
    '  await waitFor(() => expect(true).toBe(true), { timeout: 10_000 });',
    '}, 500);',
  );

  assert.deepEqual(
    scanSource('unresolved.test.tsx', text).map(({ name, waitTimeout, timeout }) => ({
      name,
      waitTimeout,
      timeout,
    })),
    [{ name: 'resolved small case', waitTimeout: 10_000, timeout: 500 }],
  );
});

test('ignores timeout properties on non-waits and decoys in text', () => {
  const text = source(
    "it('decoys', async () => {",
    "  await fetch('/api', { timeout: 9_000 });",
    "  screen.getByText('x', { timeout: 9_000 });",
    "  const text = 'waitFor(() => {}, { timeout: 9_000 })';",
    '  // waitFor(() => {}, { timeout: 9_000 });',
    '  const el = <p>waitFor( is not a call</p>;',
    '  expect(el).toBeTruthy();',
    '  expect(text).toBeTruthy();',
    '});',
  );

  assert.deepEqual(scanSource('decoys.test.tsx', text), []);
});

test('attributes module helper waits and a function defined inside the case', () => {
  const text = source(
    'async function helper(el: unknown) {',
    '  await waitFor(() => expect(el).toBeTruthy(), { timeout: 60_000 });',
    '}',
    "it('calls module helper', async () => {",
    '  await helper(document.body);',
    '});',
    "it('local helper', async () => {",
    '  const localHelper = async () => {',
    '    await waitFor(() => expect(true).toBe(true), { timeout: 10_000 });',
    '  };',
    '  await localHelper();',
    '});',
  );

  assert.deepEqual(
    scanSource('helpers.test.ts', text).map(({ name, waitTimeout, timeout }) => ({
      name,
      waitTimeout,
      timeout,
    })),
    [
      { name: 'calls module helper', waitTimeout: 60_000, timeout: 5_000 },
      { name: 'local helper', waitTimeout: 10_000, timeout: 5_000 },
    ],
  );
});

test('follows same-file helpers transitively, from hooks, and with cycles', () => {
  const text = source(
    'async function inner(el: unknown) {',
    '  await waitFor(() => expect(el).toBeTruthy(), { timeout: 20_000 });',
    '}',
    'const outer = async (el: unknown) => inner(el);',
    'const concise = (el: unknown) =>',
    '  waitFor(() => expect(el).toBeTruthy(), { timeout: 25_000 });',
    'async function first() {',
    '  await second();',
    '}',
    'async function second() {',
    '  await waitFor(() => expect(true).toBe(true), { timeout: 60_000 });',
    '  await first();',
    '}',
    'async function orphan() {',
    '  await waitFor(() => expect(true).toBe(true), { timeout: 60_000 });',
    '}',
    "it('calls outer', async () => {",
    '  await outer(document.body);',
    '  await outer(document.body);',
    '}, 20_000);',
    "it('calls concise', async () => {",
    '  await concise(document.body);',
    '}, 10_000);',
    "it('cycle', async () => {",
    '  await first();',
    '}, 1_000);',
    'beforeEach(async () => {',
    '  await outer(document.body);',
    '}, 10_000);',
  );

  assert.deepEqual(
    scanSource('helper-chain.test.ts', text).map(({ line, name, waitTimeout, timeout }) => ({
      line,
      name,
      waitTimeout,
      timeout,
    })),
    [
      {
        line: lineOf(text, 'waitFor(() => expect(el).toBeTruthy(), { timeout: 20_000 })'),
        name: 'calls outer',
        waitTimeout: 20_000,
        timeout: 20_000,
      },
      {
        line: lineOf(text, 'waitFor(() => expect(el).toBeTruthy(), { timeout: 20_000 })'),
        name: 'beforeEach',
        waitTimeout: 20_000,
        timeout: 10_000,
      },
      {
        line: lineOf(text, 'waitFor(() => expect(el).toBeTruthy(), { timeout: 25_000 })'),
        name: 'calls concise',
        waitTimeout: 25_000,
        timeout: 10_000,
      },
      {
        line: lineOf(text, 'waitFor(() => expect(true).toBe(true), { timeout: 60_000 })'),
        name: 'cycle',
        waitTimeout: 60_000,
        timeout: 1_000,
      },
    ],
  );
});

test('does not follow shadowed, indirect, or imported helpers', () => {
  const text = source(
    "import { importedHelper } from './helpers';",
    'async function helper() {',
    '  await waitFor(() => expect(true).toBe(true), { timeout: 60_000 });',
    '}',
    'const holder = { helper };',
    "it('local shadow', async () => {",
    '  const helper = async () => {};',
    '  await helper();',
    '});',
    "it('parameter shadow', async (helper: () => Promise<void>) => {",
    '  await helper();',
    '});',
    "it('property and callback dispatch', async () => {",
    '  await holder.helper();',
    '  await Promise.all([helper].map((fn) => fn()));',
    '});',
    "it('imported helper', async () => {",
    '  await importedHelper();',
    '});',
  );

  assert.deepEqual(scanSource('helper-limits.test.ts', text), []);
});

test('does not leak a nested case helper call to its outer case and deduplicates calls', () => {
  const text = source(
    'async function shared() {',
    '  await waitFor(() => expect(true).toBe(true), { timeout: 10_000 });',
    '}',
    "it('outer clean', async () => {",
    "  describe('inner', () => {",
    "    it('inner bad', async () => {",
    '      await shared();',
    '    }, 10_000);',
    '  });',
    '}, 5_000);',
    "it('calls twice', async () => {",
    '  await shared();',
    '  await shared();',
    '}, 10_000);',
  );

  assert.deepEqual(
    scanSource('nested-helper.test.ts', text).map(({ name, waitTimeout, timeout }) => ({
      name,
      waitTimeout,
      timeout,
    })),
    [
      { name: 'inner bad', waitTimeout: 10_000, timeout: 10_000 },
      { name: 'calls twice', waitTimeout: 10_000, timeout: 10_000 },
    ],
  );
});

test('recognizes direct named vitest import aliases but not local or namespace aliases', () => {
  const text = source(
    "import { it as spec, test as caseFn, vi as v, beforeEach as setup } from 'vitest';",
    "spec('spec bad', async () => {",
    '  await v.waitFor(() => expect(true).toBe(true), { timeout: 10_000 });',
    '});',
    "spec.each([1, 2])('spec each bad %i', async () => {",
    '  await v.waitFor(() => expect(true).toBe(true), { timeout: 10_000 });',
    '}, 10_000);',
    "caseFn('case fn bad', async () => {",
    '  await v.waitFor(() => expect(true).toBe(true), { timeout: 10_000 });',
    '}, 10_000);',
    'setup(async () => {',
    '  await v.waitFor(() => expect(true).toBe(true), { timeout: 10_000 });',
    '});',
    "spec('spec clean', async () => {",
    '  await v.waitFor(() => expect(true).toBe(true), { timeout: 4_000 });',
    '});',
  );

  assert.deepEqual(
    scanSource('aliases.test.ts', text).map(({ name, waitTimeout, timeout }) => ({
      name,
      waitTimeout,
      timeout,
    })),
    [
      { name: 'spec bad', waitTimeout: 10_000, timeout: 5_000 },
      { name: 'spec each bad %i', waitTimeout: 10_000, timeout: 10_000 },
      { name: 'case fn bad', waitTimeout: 10_000, timeout: 10_000 },
      { name: 'setup', waitTimeout: 10_000, timeout: 10_000 },
    ],
  );

  const unsupported = source(
    "import * as vitest from 'vitest';",
    'const spec = it;',
    "spec('local alias', async () => {",
    '  await waitFor(() => expect(true).toBe(true), { timeout: 10_000 });',
    '}, 500);',
    "vitest.it('namespace alias', async () => {",
    '  await waitFor(() => expect(true).toBe(true), { timeout: 10_000 });',
    '}, 500);',
  );
  assert.deepEqual(scanSource('unsupported-aliases.test.ts', unsupported), []);
});

test('resolves imported, re-exported, and computed budgets through local modules', () => {
  const root = mkdtempSync(path.join(tempRoot, 'values-'));
  try {
    writeFixture(
      root,
      'limits.ts',
      source(
        'export const SECOND = 1000;',
        'const BASE_WAIT = 30 * SECOND;',
        'export { BASE_WAIT as WAIT_MS };',
        'export const CASE_MS = 20 * SECOND;',
      ),
    );
    writeFixture(
      root,
      'computed.ts',
      source('export const COMPUTED_CASE = (10 + 5) * 2_000;'),
    );
    writeFixture(
      root,
      'reexport.ts',
      source(
        "export { WAIT_MS as REMOTE_WAIT, CASE_MS } from './limits';",
        "export * from './computed';",
      ),
    );
    writeFixture(
      root,
      'values.test.tsx',
      source(
        "import { beforeEach, it, waitFor } from 'vitest';",
        "import { WAIT_MS as LOCAL_WAIT, CASE_MS } from './limits';",
        "import { REMOTE_WAIT, COMPUTED_CASE } from './reexport';",
        'const SECOND = 1_000;',
        'const COMPUTED_WAIT = 30 * SECOND;',
        "it('imported case bad', async () => {",
        '  await waitFor(() => expect(true).toBe(true), { timeout: 30_000 });',
        '}, CASE_MS);',
        "it('imported wait bad', async () => {",
        '  await waitFor(() => expect(true).toBe(true), { timeout: REMOTE_WAIT });',
        '}, 30_000);',
        "it('local import alias bad', async () => {",
        '  await waitFor(() => expect(true).toBe(true), { timeout: LOCAL_WAIT });',
        '}, 30_000);',
        "it('same-file computed bad', async () => {",
        '  await waitFor(() => expect(true).toBe(true), { timeout: COMPUTED_WAIT });',
        '}, COMPUTED_WAIT);',
        "it('computed clean', async () => {",
        '  await waitFor(() => expect(true).toBe(true), { timeout: 20_000 });',
        '}, COMPUTED_CASE);',
        'beforeEach(async () => {',
        '  await waitFor(() => expect(true).toBe(true), { timeout: CASE_MS });',
        '}, 20_000);',
      ),
    );

    assert.deepEqual(
      scanRepo(root).map(({ line, name, waitTimeout, timeout }) => ({
        line,
        name,
        waitTimeout,
        timeout,
      })),
      [
        { line: 7, name: 'imported case bad', waitTimeout: 30_000, timeout: 20_000 },
        { line: 10, name: 'imported wait bad', waitTimeout: 30_000, timeout: 30_000 },
        { line: 13, name: 'local import alias bad', waitTimeout: 30_000, timeout: 30_000 },
        { line: 16, name: 'same-file computed bad', waitTimeout: 30_000, timeout: 30_000 },
        { line: 22, name: 'beforeEach', waitTimeout: 20_000, timeout: 20_000 },
      ],
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('skips unresolved, cyclic, conflicting, default, namespace, and outside-root budgets', () => {
  const root = mkdtempSync(path.join(tempRoot, 'unresolved-'));
  try {
    writeFixture(
      root,
      'dynamic.ts',
      source("export const DYNAMIC = Number('30000');"),
    );
    writeFixture(
      root,
      'default.ts',
      source('const DEFAULT_WAIT = 30_000;', 'export default DEFAULT_WAIT;'),
    );
    writeFixture(
      root,
      'cycle-a.ts',
      source("import { B } from './cycle-b';", 'export const A = B + 1_000;'),
    );
    writeFixture(
      root,
      'cycle-b.ts',
      source("import { A } from './cycle-a';", 'export const B = A;'),
    );
    writeFixture(root, 'star-a.ts', source('export const X = 1_000;'));
    writeFixture(root, 'star-b.ts', source('export const X = 2_000;'));
    writeFixture(
      root,
      'star.ts',
      source("export * from './star-a';", "export * from './star-b';"),
    );
    writeFixture(root, 'namespace.ts', source('export const WAIT = 30_000;'));
    writeFileSync(
      path.join(tempRoot, 'outside-const.ts'),
      source('export const OUTSIDE = 10_000;'),
    );
    writeFixture(
      root,
      'unresolved.test.tsx',
      source(
        "import { it, waitFor } from 'vitest';",
        "import { DYNAMIC } from './dynamic';",
        "import DEFAULT_WAIT from './default';",
        "import { MISSING } from './does-not-exist';",
        "import { A as CYCLE } from './cycle-a';",
        "import { X as STAR } from './star';",
        "import * as ns from './namespace';",
        "import { OUTSIDE } from '../../../../outside-const';",
        "it('dynamic wait', async () => {",
        "  await waitFor(() => expect(true).toBe(true), { timeout: 1_000 * Number('10') });",
        '}, 500);',
        "it('dynamic case', async () => {",
        '  await waitFor(() => expect(true).toBe(true), { timeout: 10_000 });',
        '}, DYNAMIC);',
        "it('default case', async () => {",
        '  await waitFor(() => expect(true).toBe(true), { timeout: 10_000 });',
        '}, DEFAULT_WAIT);',
        "it('missing case', async () => {",
        '  await waitFor(() => expect(true).toBe(true), { timeout: 10_000 });',
        '}, MISSING);',
        "it('cycle case', async () => {",
        '  await waitFor(() => expect(true).toBe(true), { timeout: 10_000 });',
        '}, CYCLE);',
        "it('star conflict', async () => {",
        '  await waitFor(() => expect(true).toBe(true), { timeout: 10_000 });',
        '}, STAR);',
        "it('namespace case', async () => {",
        '  await waitFor(() => expect(true).toBe(true), { timeout: 10_000 });',
        '}, ns.WAIT);',
        "it('outside case', async () => {",
        '  await waitFor(() => expect(true).toBe(true), { timeout: 10_000 });',
        '}, OUTSIDE);',
        "it('resolved small', async () => {",
        '  await waitFor(() => expect(true).toBe(true), { timeout: 10_000 });',
        '}, 500);',
      ),
    );

    assert.deepEqual(
      scanRepo(root).map(({ name, waitTimeout, timeout }) => ({ name, waitTimeout, timeout })),
      [{ name: 'resolved small', waitTimeout: 10_000, timeout: 500 }],
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
    rmSync(path.join(tempRoot, 'outside-const.ts'), { force: true });
  }
});

test('does not resolve a module constant shadowed by a local binding', () => {
  const text = source(
    'const LIMIT = 30_000;',
    'const WAIT = 30_000;',
    "it('shadowed wait', async () => {",
    '  const WAIT = 10;',
    '  await waitFor(() => expect(true).toBe(true), { timeout: WAIT });',
    '}, 500);',
    "describe('nested', () => {",
    '  const LIMIT = 500;',
    "  it('shadowed case', async () => {",
    '    await waitFor(() => expect(true).toBe(true), { timeout: 40_000 });',
    '  }, LIMIT);',
    '});',
    "it('module const', async () => {",
    '  await waitFor(() => expect(true).toBe(true), { timeout: WAIT });',
    '}, 10_000);',
  );

  assert.deepEqual(
    scanSource('shadowed-const.test.ts', text).map(({ name, waitTimeout, timeout }) => ({
      name,
      waitTimeout,
      timeout,
    })),
    [{ name: 'module const', waitTimeout: 30_000, timeout: 10_000 }],
  );
});

test('uses the waitForUi default and override budgets', () => {
  const text = source(
    "it('ui default equal', async () => {",
    '  await waitForUi(() => expect(true).toBe(true));',
    '}, 3_000);',
    "it('ui default below', async () => {",
    '  await waitForUi(() => expect(true).toBe(true));',
    '}, 3_001);',
    "it('ui override bad', async () => {",
    '  await waitForUi(() => expect(true).toBe(true), { timeout: 6_000 });',
    '});',
    "it('ui override clean', async () => {",
    '  await waitForUi(() => expect(true).toBe(true), { timeout: 6_000 });',
    '}, 30_000);',
  );

  assert.deepEqual(
    scanSource('ui.test.tsx', text).map(({ name, waitTimeout, timeout }) => ({
      name,
      waitTimeout,
      timeout,
    })),
    [
      { name: 'ui default equal', waitTimeout: 3_000, timeout: 3_000 },
      { name: 'ui override bad', waitTimeout: 6_000, timeout: 5_000 },
    ],
  );
});

test('skips a non-object options variable instead of guessing its timeout', () => {
  const waitForText = source(
    "it('options variable', async () => {",
    '  await waitFor(() => expect(true).toBe(true), OPTIONS);',
    '}, 500);',
  );
  assert.deepEqual(scanSource('options-variable.test.tsx', waitForText), []);

  const findByText = source(
    "it('find options variable', async () => {",
    "  await screen.findByText('x', undefined, OPTIONS);",
    '}, 500);',
  );
  assert.deepEqual(scanSource('find-options-variable.test.tsx', findByText), []);
});

test('the CLI reports violations and handles help, clean, and bad roots', () => {
  const badRoot = mkdtempSync(path.join(tempRoot, 'bad-'));
  try {
    writeFixture(
      badRoot,
      'bad.test.tsx',
      source(
        "it('bad case', async () => {",
        '  await waitFor(() => expect(true).toBe(true), { timeout: 10_000 });',
        '});',
      ),
    );

    const failed = runCli(['--root', badRoot]);
    assert.equal(failed.status, 1);
    assert.equal(failed.stdout, '');
    assert.match(
      failed.stderr,
      /src\/web\/src\/bad\.test\.tsx:2: "bad case": wait timeout 10000 ms is not below the case timeout 5000 ms/,
    );

    assert.equal(runCli([`--root=${badRoot}`]).status, 1);

    rmSync(path.join(badRoot, 'src'), { recursive: true, force: true });
    writeFixture(
      badRoot,
      'clean.test.tsx',
      source(
        "it('clean case', async () => {",
        '  await waitFor(() => expect(true).toBe(true), { timeout: 4_000 });',
        '});',
      ),
    );

    const clean = runCli(['--root', badRoot]);
    assert.equal(clean.status, 0);
    assert.equal(clean.stdout, '');
    assert.equal(clean.stderr, '');

    const help = runCli(['--help']);
    assert.equal(help.status, 0);
    assert.match(help.stdout, /Usage: node scripts\/check-web-wait-budgets\.mjs/);

    const missing = runCli(['--root', path.join(badRoot, 'missing')]);
    assert.equal(missing.status, 2);
    assert.match(missing.stderr, /check-web-wait-budgets:/);

    assert.equal(runCli(['--nope']).status, 2);
    assert.equal(runCli(['--root']).status, 2);
    assert.equal(runCli(['extra']).status, 2);
  } finally {
    rmSync(badRoot, { recursive: true, force: true });
  }
});

test('the current tree is clean and the npm/lint wiring is present', () => {
  assert.deepEqual(scanRepo(repoRoot), []);

  const packageJson = JSON.parse(readFileSync(path.join(repoRoot, 'package.json'), 'utf8'));
  assert.equal(
    packageJson.scripts['check:web-wait-budgets'],
    'node scripts/check-web-wait-budgets.mjs',
  );

  const steps = (packageJson.scripts.lint ?? '').split(' && ');
  const timerIndex = steps.indexOf('npm run --silent check:web-timer-waits');
  const terminalIndex = steps.indexOf('npm run --silent check:web-terminal-add');
  const budgetIndex = steps.indexOf('npm run --silent check:web-wait-budgets');
  assert.ok(timerIndex >= 0, 'npm run lint must still invoke the timer-wait guard');
  assert.equal(
    terminalIndex,
    timerIndex + 1,
    'npm run lint must run the toolbar guard right after the timer-wait guard',
  );
  assert.equal(
    budgetIndex,
    terminalIndex + 1,
    'npm run lint must run the wait-budget guard right after the toolbar guard',
  );

  const waitForSource = readFileSync(
    path.join(repoRoot, 'src', 'web', 'src', 'test', 'waitFor.ts'),
    'utf8',
  );
  assert.match(
    waitForSource,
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
  assert.deepEqual(parseArgs(['--root=/tmp/example']), {
    root: '/tmp/example',
    help: false,
  });
  assert.deepEqual(parseArgs(['--help']), { root: repoRoot, help: true });
  assert.deepEqual(parseArgs(['-h']), { root: repoRoot, help: true });
  assert.throws(() => parseArgs(['--nope']), UsageError);
  assert.throws(() => parseArgs(['--root']), UsageError);
  assert.throws(() => parseArgs(['extra']), UsageError);

  assert.equal(
    formatViolation({
      file: 'src/web/src/A.test.tsx',
      line: 12,
      name: 'loads',
      waitTimeout: 10_000,
      timeout: 5_000,
    }),
    'src/web/src/A.test.tsx:12: "loads": wait timeout 10000 ms is not below the case timeout 5000 ms',
  );
});