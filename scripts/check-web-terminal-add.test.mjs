// Offline guards for scripts/check-web-terminal-add.mjs. The fixture sources
// are parsed with the same per-file TypeScript API as the real tree, so the
// toolbar-`+` rule, the allowlist marker, and TSX decoys are exercised without a
// browser or Vitest.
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
} from './check-web-terminal-add.mjs';
import { testTmpDir } from './test-tmp.mjs';

const repoRoot = path.resolve(fileURLToPath(new URL('..', import.meta.url)));
const script = path.join(repoRoot, 'scripts', 'check-web-terminal-add.mjs');
const target = 'src/web/src/TerminalPanel.test.tsx';

function source(...lines) {
  return lines.join('\n');
}

function lineOf(text, needle) {
  const index = text.indexOf(needle);
  assert.ok(index >= 0, `fixture must contain ${needle}`);
  return text.slice(0, index).split('\n').length;
}

function linesOf(text, needle) {
  const lines = [];
  let index = text.indexOf(needle);
  while (index >= 0) {
    lines.push(text.slice(0, index).split('\n').length);
    index = text.indexOf(needle, index + 1);
  }
  return lines;
}

const imports = source(
  "import { fireEvent, screen } from '@testing-library/react';",
  "import { it } from 'vitest';",
  "import { waitForUi } from './test/waitFor';",
);

const helper = source(
  'async function newTerminalButton(): Promise<HTMLElement> {',
  '  return waitForUi(() => {',
  "    const button = screen.getByRole('button', { name: /^New terminal:/ });",
  '    expect(button).toBeEnabled();',
  '    return button;',
  '  });',
  '}',
);

function fixture(...body) {
  return source(imports, helper, ...body);
}

function violationsOf(text) {
  return scanSource(target, text);
}

let tempRoot;

before(() => {
  tempRoot = testTmpDir('aps-web-terminal-add-');
});

after(() => {
  rmSync(tempRoot, { recursive: true, force: true });
});

function writeFixture(root, text) {
  const file = path.join(root, target);
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, text);
}

function runCli(args) {
  return spawnSync(process.execPath, [script, ...args], {
    cwd: repoRoot,
    encoding: 'utf8',
  });
}

test('rejects a raw toolbar + click with no readiness wait', () => {
  const text = fixture(
    "it('raw', async () => {",
    "  fireEvent.click(await screen.findByRole('button', { name: /^New terminal:/ }));",
    '});',
  );

  const violations = violationsOf(text);

  assert.deepEqual(
    violations.map(({ file, line }) => ({ file, line })),
    [
      {
        file: target,
        line: lineOf(text, 'fireEvent.click('),
      },
    ],
  );
  assert.match(violations[0].message, /toolbar \+ clicked through findByRole\(\)/);
  assert.match(violations[0].message, /newTerminalButton\(\)/);
  assert.match(violations[0].message, /aps-allow-new-terminal-race/);
});

test('rejects a raw lookup bound to a variable and clicked later', () => {
  const text = fixture(
    "it('bound', async () => {",
    "  const add = await screen.findByRole('button', { name: /^New terminal:/ });",
    '  expect(add).toBeDisabled();',
    '  fireEvent.click(add);',
    '});',
  );

  assert.deepEqual(
    violationsOf(text).map(({ line }) => line),
    [lineOf(text, 'fireEvent.click(add);')],
  );
});

test('rejects a raw click resolved with getByRole inside the same case', () => {
  const text = fixture(
    "it('get', async () => {",
    "  fireEvent.click(screen.getByRole('button', { name: 'New terminal: up to 4 sessions' }));",
    '});',
  );

  assert.deepEqual(
    violationsOf(text).map(({ line }) => line),
    [lineOf(text, 'fireEvent.click(')],
  );
});

test('rejects toolbar + clicks from array role lookups and element extraction', () => {
  const text = fixture(
    "it('getAll inline', async () => {",
    "  fireEvent.click(screen.getAllByRole('button', { name: /^New terminal:/ })[0]);",
    '});',
    "it('getAll method', async () => {",
    "  screen.getAllByRole('button', { name: /^New terminal:/ })[0].click();",
    '});',
    "it('findAll awaited', async () => {",
    "  fireEvent.click((await screen.findAllByRole('button', { name: /^New terminal:/ }))[0]);",
    '});',
    "it('queryAll at', async () => {",
    "  fireEvent.click(screen.queryAllByRole('button', { name: /^New terminal:/ }).at(0));",
    '});',
    "it('bound array', async () => {",
    "  const buttons = screen.getAllByRole('button', { name: /^New terminal:/ });",
    '  fireEvent.click(buttons[0]);',
    '  buttons.at(0).click();',
    '});',
    "it('element from bound array', async () => {",
    "  const buttons = screen.getAllByRole('button', { name: /^New terminal:/ });",
    '  const add = buttons[1];',
    '  fireEvent.click(add);',
    '});',
    "it('destructured element', async () => {",
    "  const [add] = await screen.findAllByRole('button', { name: /^New terminal:/ });",
    '  fireEvent.click(add);',
    '});',
    "it('bound element', async () => {",
    "  const add = screen.getAllByRole('button', { name: /^New terminal:/ })[0];",
    '  add.click();',
    '});',
  );

  const violations = violationsOf(text);
  assert.deepEqual(
    violations.map(({ line }) => line),
    [
      lineOf(text, 'fireEvent.click(screen.getAllByRole('),
      lineOf(text, "screen.getAllByRole('button', { name: /^New terminal:/ })[0].click();"),
      lineOf(text, 'fireEvent.click((await screen.findAllByRole('),
      lineOf(text, 'fireEvent.click(screen.queryAllByRole('),
      lineOf(text, 'fireEvent.click(buttons[0]);'),
      lineOf(text, 'buttons.at(0).click();'),
      ...linesOf(text, 'fireEvent.click(add);'),
      lineOf(text, 'add.click();'),
    ],
  );
  const messages = violations.map(({ message }) => message);
  assert.match(messages[0], /through getAllByRole\(\)/);
  assert.match(messages[2], /through findAllByRole\(\)/);
  assert.match(messages[3], /through queryAllByRole\(\)/);
  assert.match(messages[messages.length - 1], /through getAllByRole\(\)/);
});

test('rejects toolbar + clicks through within wrappers and wrapper-bound queries', () => {
  const text = fixture(
    "it('direct wrapper', async () => {",
    "  fireEvent.click(within(container).findByRole('button', { name: /^New terminal:/ }));",
    '});',
    "it('direct wrapper method', async () => {",
    "  within(container).findByRole('button', { name: /^New terminal:/ }).click();",
    '});',
    "it('wrapper array', async () => {",
    "  fireEvent.click(within(container).getAllByRole('button', { name: /^New terminal:/ })[0]);",
    '});',
    "it('bound wrapper', async () => {",
    '  const ui = within(container);',
    "  fireEvent.click(await ui.findByRole('button', { name: /^New terminal:/ }));",
    "  fireEvent.click(ui.getAllByRole('button', { name: /^New terminal:/ })[0]);",
    '});',
    "it('destructured wrapper helper', async () => {",
    '  const { findByRole } = within(container);',
    "  fireEvent.click(await findByRole('button', { name: /^New terminal:/ }));",
    '});',
  );

  const violations = violationsOf(text);
  assert.deepEqual(
    violations.map(({ line }) => line),
    [
      lineOf(text, 'fireEvent.click(within(container).findByRole('),
      lineOf(
        text,
        "within(container).findByRole('button', { name: /^New terminal:/ }).click();",
      ),
      lineOf(text, 'fireEvent.click(within(container).getAllByRole('),
      lineOf(text, 'fireEvent.click(await ui.findByRole('),
      lineOf(text, 'fireEvent.click(ui.getAllByRole('),
      lineOf(text, 'fireEvent.click(await findByRole('),
    ],
  );
  const messages = violations.map(({ message }) => message);
  assert.match(messages[0], /through findByRole\(\)/);
  assert.match(messages[2], /through getAllByRole\(\)/);
  assert.match(messages[5], /through findByRole\(\)/);
});

test('rejects toolbar + clicks through destructured role helpers', () => {
  const text = fixture(
    "it('screen helper inline', async () => {",
    '  const { findByRole } = screen;',
    "  fireEvent.click(await findByRole('button', { name: /^New terminal:/ }));",
    '});',
    "it('screen helper bound', async () => {",
    '  const { getByRole } = screen;',
    "  const add = getByRole('button', { name: /^New terminal:/ });",
    '  add.click();',
    '});',
    "it('renamed helper', async () => {",
    '  const { findByRole: findAdd } = screen;',
    "  fireEvent.click(await findAdd('button', { name: 'New terminal: up to 4 sessions' }));",
    '});',
    "it('array helper', async () => {",
    '  const { getAllByRole } = screen;',
    "  fireEvent.click(getAllByRole('button', { name: /^New terminal:/ })[0]);",
    '});',
    "it('query helper', async () => {",
    '  const { queryByRole } = screen;',
    "  fireEvent.click(queryByRole('button', { name: /^New terminal:/ }));",
    '});',
    "it('findAll helper', async () => {",
    '  const { findAllByRole } = screen;',
    "  fireEvent.click((await findAllByRole('button', { name: /^New terminal:/ }))[0]);",
    '});',
    "it('queryAll helper', async () => {",
    '  const { queryAllByRole } = screen;',
    "  fireEvent.click(queryAllByRole('button', { name: /^New terminal:/ }).at(0));",
    '});',
  );

  const violations = violationsOf(text);
  assert.deepEqual(
    violations.map(({ line }) => line),
    [
      lineOf(text, 'fireEvent.click(await findByRole('),
      lineOf(text, 'add.click();'),
      lineOf(text, 'fireEvent.click(await findAdd('),
      lineOf(text, 'fireEvent.click(getAllByRole('),
      lineOf(text, 'fireEvent.click(queryByRole('),
      lineOf(text, 'fireEvent.click((await findAllByRole('),
      lineOf(text, 'fireEvent.click(queryAllByRole('),
    ],
  );
  const messages = violations.map(({ message }) => message);
  assert.match(messages[0], /through findByRole\(\)/);
  assert.match(messages[2], /through findByRole\(\)/);
  assert.match(messages[3], /through getAllByRole\(\)/);
  assert.match(messages[4], /through queryByRole\(\)/);
  assert.match(messages[5], /through findAllByRole\(\)/);
  assert.match(messages[6], /through queryAllByRole\(\)/);
});

test('ignores non-toolbar names through array, wrapper, and destructured-helper shapes', () => {
  const text = fixture(
    "it('non-toolbar shapes', async () => {",
    '  const { findByRole, getAllByRole, queryByRole } = screen;',
    '  const { findByRole: scopedFind } = within(container);',
    "  const close = screen.getAllByRole('button', { name: /^Close terminal/ });",
    '  fireEvent.click(close[0]);',
    "  fireEvent.click(within(container).getAllByRole('button', { name: /^Close terminal/ })[0]);",
    "  fireEvent.click(await findByRole('button', { name: 'Close terminal 1' }));",
    "  fireEvent.click(await scopedFind('button', { name: 'Close all exited terminals' }));",
    "  fireEvent.click(getAllByRole('button', { name: /^Close terminal/ })[0]);",
    "  fireEvent.click(queryByRole('button', { name: 'Reconnect' }));",
    '});',
  );

  assert.deepEqual(violationsOf(text), []);
});

test('keeps readiness waits and the allow marker effective for new target shapes', () => {
  const text = fixture(
    "it('settled array', async () => {",
    "  await waitForUi(() => expect(screen.queryByText('Loading terminals…')).not.toBeInTheDocument());",
    "  fireEvent.click(screen.getAllByRole('button', { name: /^New terminal:/ })[0]);",
    '});',
    "it('settled wrapper helper', async () => {",
    '  const { findByRole } = screen;',
    '  await waitForUi(() => expect(FakeWebSocket.urls).toHaveLength(1));',
    "  fireEvent.click(await findByRole('button', { name: /^New terminal:/ }));",
    '});',
    "it('marked array', async () => {",
    '  // aps-allow-new-terminal-race: deliberate disabled array click',
    "  fireEvent.click(screen.getAllByRole('button', { name: /^New terminal:/ })[0]);",
    '});',
    "it('ready helper', async () => {",
    '  fireEvent.click(await newTerminalButton());',
    '});',
  );

  assert.deepEqual(violationsOf(text), []);
});

test('rejects toolbar + clicks through collection transforms', () => {
  const text = fixture(
    "it('filter inline', async () => {",
    "  fireEvent.click(screen.getAllByRole('button', { name: /^New terminal:/ }).filter((button) => !button.hasAttribute('disabled'))[0]);",
    '});',
    "it('filter and slice bound', async () => {",
    "  const buttons = screen.getAllByRole('button', { name: /^New terminal:/ });",
    "  const shown = buttons.filter((button) => !button.hasAttribute('disabled'));",
    '  fireEvent.click(shown[0]);',
    '  shown.slice(0, 1).at(0).click();',
    '});',
    "it('find transforms', async () => {",
    "  const buttons = screen.queryAllByRole('button', { name: /^New terminal:/ });",
    '  fireEvent.click(buttons.find((button) => button));',
    '  buttons.findLast((button) => button).click();',
    '});',
    "it('array from and spread', async () => {",
    "  const buttons = await screen.findAllByRole('button', { name: /^New terminal:/ });",
    '  fireEvent.click(Array.from(buttons)[0]);',
    '  fireEvent.click([...buttons][0]);',
    '  fireEvent.click([...buttons].slice(0, 1).at(0));',
    '});',
    "it('mapped and popped', async () => {",
    "  const buttons = screen.queryAllByRole('button', { name: /^New terminal:/ });",
    '  buttons.map((button) => button).pop().click();',
    '  buttons.toSorted(() => 0).shift().click();',
    '});',
    "it('wrapper transformed', async () => {",
    '  const { getAllByRole: all } = within(container);',
    "  const add = all('button', { name: /^New terminal:/ }).filter(Boolean).find(Boolean);",
    '  add.click();',
    '});',
  );

  const violations = violationsOf(text);
  assert.deepEqual(
    violations.map(({ line }) => line),
    [
      lineOf(text, "fireEvent.click(screen.getAllByRole('button', { name: /^New terminal:/ }).filter"),
      lineOf(text, 'fireEvent.click(shown[0]);'),
      lineOf(text, 'shown.slice(0, 1).at(0).click();'),
      lineOf(text, 'fireEvent.click(buttons.find('),
      lineOf(text, 'buttons.findLast('),
      lineOf(text, 'fireEvent.click(Array.from(buttons)[0]);'),
      lineOf(text, 'fireEvent.click([...buttons][0]);'),
      lineOf(text, 'fireEvent.click([...buttons].slice(0, 1).at(0));'),
      lineOf(text, 'buttons.map((button) => button).pop().click();'),
      lineOf(text, 'buttons.toSorted(() => 0).shift().click();'),
      lineOf(text, 'add.click();'),
    ],
  );
  const messages = violations.map(({ message }) => message);
  assert.match(messages[0], /through getAllByRole\(\)/);
  assert.match(messages[1], /through getAllByRole\(\)/);
  assert.match(messages[2], /through getAllByRole\(\)/);
  assert.match(messages[3], /through queryAllByRole\(\)/);
  assert.match(messages[4], /through queryAllByRole\(\)/);
  assert.match(messages[5], /through findAllByRole\(\)/);
  assert.match(messages[6], /through findAllByRole\(\)/);
  assert.match(messages[7], /through findAllByRole\(\)/);
  assert.match(messages[8], /through queryAllByRole\(\)/);
  assert.match(messages[9], /through queryAllByRole\(\)/);
  assert.match(messages[10], /through getAllByRole\(\)/);
});

test('rejects toolbar + clicks through role-helper property aliases', () => {
  const text = fixture(
    "it('screen property alias inline', async () => {",
    '  const find = screen.findByRole;',
    "  fireEvent.click(await find('button', { name: /^New terminal:/ }));",
    '});',
    "it('screen property alias bound', async () => {",
    '  const get = screen.getByRole;',
    "  const add = get('button', { name: 'New terminal: up to 4 sessions' });",
    '  add.click();',
    '});',
    "it('collection aliases', async () => {",
    '  const all = screen.getAllByRole;',
    "  fireEvent.click(all('button', { name: /^New terminal:/ }).filter(Boolean)[0]);",
    "  const query = screen['queryAllByRole'];",
    "  query('button', { name: /^New terminal:/ }).slice(0, 1)[0].click();",
    '});',
    "it('query property alias', async () => {",
    '  const query = screen.queryByRole;',
    "  fireEvent.click(query('button', { name: /^New terminal:/ }));",
    '});',
    "it('within property aliases', async () => {",
    '  const ui = within(container);',
    '  const find = ui.findByRole;',
    "  const scopedAdd = await find('button', { name: /^New terminal:/ });",
    '  scopedAdd.click();',
    "  const findAll = within(container)['findAllByRole'];",
    "  fireEvent.click((await findAll('button', { name: /^New terminal:/ }))[0]);",
    '});',
    "it('alias call site name', async () => {",
    '  const findAlias = screen.findByRole;',
    "  fireEvent.click(await findAlias('button', { name: /^Close terminal/ }));",
    "  fireEvent.click(await findAlias('button', { name: /^New terminal:/ }));",
    '});',
  );

  const violations = violationsOf(text);
  assert.deepEqual(
    violations.map(({ line }) => line),
    [
      lineOf(text, "fireEvent.click(await find('button'"),
      lineOf(text, 'add.click();'),
      lineOf(text, "fireEvent.click(all('button'"),
      lineOf(text, "query('button', { name: /^New terminal:/ }).slice"),
      lineOf(text, "fireEvent.click(query('button'"),
      lineOf(text, 'scopedAdd.click();'),
      lineOf(text, "fireEvent.click((await findAll('button'"),
      lineOf(text, "fireEvent.click(await findAlias('button', { name: /^New terminal:/ }));"),
    ],
  );
  const messages = violations.map(({ message }) => message);
  assert.match(messages[0], /through findByRole\(\)/);
  assert.match(messages[1], /through getByRole\(\)/);
  assert.match(messages[2], /through getAllByRole\(\)/);
  assert.match(messages[3], /through queryAllByRole\(\)/);
  assert.match(messages[4], /through queryByRole\(\)/);
  assert.match(messages[5], /through findByRole\(\)/);
  assert.match(messages[6], /through findAllByRole\(\)/);
  assert.match(messages[7], /through findByRole\(\)/);
});

test('rejects toolbar + clicks through module-level helpers and honors shadowing', () => {
  const text = fixture(
    'const { findByRole, getAllByRole: all } = screen;',
    'const findAlias = screen.findByRole;',
    "it('module destructured inline', async () => {",
    "  fireEvent.click(await findByRole('button', { name: /^New terminal:/ }));",
    '});',
    "it('module renamed collection bound', async () => {",
    "  const buttons = all('button', { name: /^New terminal:/ });",
    '  const add = buttons.filter(Boolean)[0];',
    '  add.click();',
    '});',
    "it('module property alias', async () => {",
    "  fireEvent.click(await findAlias('button', { name: /^New terminal:/ }));",
    '});',
    "it('same-case non-helper shadow', async () => {",
    '  const findByRole = vi.fn();',
    "  fireEvent.click(findByRole('button', { name: /^New terminal:/ }));",
    '});',
    "it('uninitialized local shadow', async () => {",
    '  let findByRole;',
    '  findByRole = () => null;',
    "  fireEvent.click(findByRole('button', { name: /^New terminal:/ }));",
    '});',
    "it('declares local helper', async () => {",
    '  const findLocal = screen.findByRole;',
    "  fireEvent.click(await findLocal('button', { name: /^New terminal:/ }));",
    '});',
    "it('does not reuse local helper', async () => {",
    "  fireEvent.click(await findLocal('button', { name: /^New terminal:/ }));",
    '});',
  );

  const violations = violationsOf(text);
  assert.deepEqual(
    violations.map(({ line }) => line),
    [
      lineOf(text, "fireEvent.click(await findByRole('button'"),
      lineOf(text, 'add.click();'),
      lineOf(text, "fireEvent.click(await findAlias('button'"),
      lineOf(text, "fireEvent.click(await findLocal('button'"),
    ],
  );
  const messages = violations.map(({ message }) => message);
  assert.match(messages[0], /through findByRole\(\)/);
  assert.match(messages[1], /through getAllByRole\(\)/);
  assert.match(messages[2], /through findByRole\(\)/);
  assert.match(messages[3], /through findByRole\(\)/);
});

test('keeps readiness waits and allow markers effective for transforms and module helpers', () => {
  const text = fixture(
    'const { findByRole } = screen;',
    "it('waited transform', async () => {",
    "  await waitForUi(() => expect(screen.queryByText('Loading terminals…')).not.toBeInTheDocument());",
    "  const buttons = screen.getAllByRole('button', { name: /^New terminal:/ });",
    '  fireEvent.click(buttons.filter(Boolean)[0]);',
    '});',
    "it('waited module helper', async () => {",
    '  await waitForUi(() => expect(FakeWebSocket.urls).toHaveLength(1));',
    "  fireEvent.click(await findByRole('button', { name: /^New terminal:/ }));",
    '});',
    "it('marked transform', async () => {",
    '  // aps-allow-new-terminal-race: deliberate transformed disabled click',
    "  fireEvent.click(screen.getAllByRole('button', { name: /^New terminal:/ }).filter(Boolean)[0]);",
    '});',
    "it('marked module helper', async () => {",
    '  // aps-allow-new-terminal-race: deliberate module-helper disabled click',
    "  fireEvent.click(await findByRole('button', { name: /^New terminal:/ }));",
    '});',
  );

  assert.deepEqual(violationsOf(text), []);
});

test('does not carry readiness waits across cases for transforms or module helpers', () => {
  const text = fixture(
    'const { findByRole } = screen;',
    "it('settled first', async () => {",
    "  await waitForUi(() => expect(screen.queryByText('Loading terminals…')).not.toBeInTheDocument());",
    "  fireEvent.click(await findByRole('button', { name: /^New terminal:/ }));",
    '});',
    "it('next transform', async () => {",
    "  const buttons = screen.getAllByRole('button', { name: /^New terminal:/ });",
    '  fireEvent.click(buttons.filter(Boolean)[0]);',
    '});',
    "it('next module helper', async () => {",
    "  fireEvent.click(await findByRole('button', { name: /^New terminal:/ }));",
    '});',
  );

  const violations = violationsOf(text);
  assert.deepEqual(
    violations.map(({ line }) => line),
    [
      lineOf(text, 'fireEvent.click(buttons.filter(Boolean)[0]);'),
      linesOf(text, "fireEvent.click(await findByRole('button', { name: /^New terminal:/ }));")[1],
    ],
  );
  const messages = violations.map(({ message }) => message);
  assert.match(messages[0], /through getAllByRole\(\)/);
  assert.match(messages[1], /through findByRole\(\)/);
});

test('ignores non-toolbar names through transforms and helper aliases', () => {
  const text = fixture(
    'const { findByRole } = screen;',
    'const findAlias = screen.findByRole;',
    "it('non-toolbar new shapes', async () => {",
    "  const close = screen.getAllByRole('button', { name: /^Close terminal/ });",
    '  fireEvent.click(close.filter(Boolean)[0]);',
    '  fireEvent.click(Array.from(close)[0]);',
    "  fireEvent.click(within(container).getAllByRole('button', { name: /^Close terminal/ }).filter(Boolean)[0]);",
    "  fireEvent.click(await findByRole('button', { name: /^Close terminal/ }));",
    "  fireEvent.click(await findAlias('button', { name: /^Close terminal/ }));",
    '  const find = screen.findByRole;',
    "  fireEvent.click(await find('button', { name: /^Close terminal/ }));",
    '});',
  );

  assert.deepEqual(violationsOf(text), []);
});

test('ignores retained unresolved helper and result-binding shapes', () => {
  const text = fixture(
    "const buttons = screen.getAllByRole('button', { name: /^New terminal:/ });",
    'const { findByRole } = screen;',
    'function wrapperFind() {',
    "  return screen.findByRole('button', { name: /^New terminal:/ });",
    '}',
    "it('module result binding', async () => {",
    '  fireEvent.click(buttons[0]);',
    '});',
    "it('local wrapper function', async () => {",
    '  fireEvent.click(wrapperFind());',
    '});',
    "it('alias chain', async () => {",
    '  const find = screen.findByRole;',
    '  const findAgain = find;',
    "  fireEvent.click(await findAgain('button', { name: /^New terminal:/ }));",
    '});',
    "it('dynamic key', async () => {",
    "  const method = 'findByRole';",
    "  fireEvent.click(await screen[method]('button', { name: /^New terminal:/ }));",
    '});',
    "it('module helper still resolves', async () => {",
    "  fireEvent.click(await findByRole('button', { name: /^New terminal:/ }));",
    '});',
  );

  const violations = violationsOf(text);
  assert.deepEqual(
    violations.map(({ line }) => line),
    [lineOf(text, "fireEvent.click(await findByRole('button', { name: /^New terminal:/ }));")],
  );
  assert.match(violations[0].message, /through findByRole\(\)/);
});

test('accepts the readiness helper inline, bound, and through a method click', () => {
  const text = fixture(
    "it('inline helper', async () => {",
    '  fireEvent.click(await newTerminalButton());',
    '});',
    "it('bound helper', async () => {",
    '  const add = await newTerminalButton();',
    '  add.click();',
    '  add.click();',
    '});',
  );

  assert.deepEqual(violationsOf(text), []);
});

test('accepts a raw click after a settled Loading terminals wait in the same case', () => {
  const text = fixture(
    "it('settled loading', async () => {",
    "  await waitForUi(() => expect(screen.queryByText('Loading terminals…')).not.toBeInTheDocument());",
    '  fireEvent.click(',
    "    await screen.findByRole('button', { name: 'New terminal: up to 4 sessions' }),",
    '  );',
    '});',
  );

  assert.deepEqual(violationsOf(text), []);
});

test('accepts a raw click after a WebSocket wait in the same case', () => {
  const text = fixture(
    "it('settled socket', async () => {",
    '  await waitForUi(() => expect(FakeWebSocket.urls).toHaveLength(1));',
    "  fireEvent.click(await screen.findByRole('button', { name: /^New terminal:/ }));",
    '});',
  );

  assert.deepEqual(violationsOf(text), []);
});

test('does not treat a loading-presence wait as readiness evidence', () => {
  const text = fixture(
    "it('still loading', async () => {",
    "  await waitForUi(() => expect(screen.queryByText('Loading terminals…')).toBeInTheDocument());",
    "  fireEvent.click(await screen.findByRole('button', { name: /^New terminal:/ }));",
    '});',
  );

  assert.deepEqual(
    violationsOf(text).map(({ line }) => line),
    [lineOf(text, 'fireEvent.click(')],
  );
});

test('does not count a wait after the click or in another case', () => {
  const text = fixture(
    "it('wait after click', async () => {",
    "  fireEvent.click(await screen.findByRole('button', { name: /^New terminal:/ }));",
    "  await waitForUi(() => expect(screen.queryByText('Loading terminals…')).not.toBeInTheDocument());",
    '});',
    "it('wait in another case', async () => {",
    "  await waitForUi(() => expect(screen.queryByText('Loading terminals…')).not.toBeInTheDocument());",
    '});',
    "it('raw after sibling wait', async () => {",
    "  fireEvent.click(await screen.findByRole('button', { name: /^New terminal:/ }));",
    '});',
  );

  assert.deepEqual(
    violationsOf(text).map(({ line }) => line),
    [
      lineOf(text, "fireEvent.click(await screen.findByRole('button', { name: /^New terminal:/ }));"),
      linesOf(text, "fireEvent.click(await screen.findByRole('button', { name: /^New terminal:/ }));")[1],
    ],
  );
});

test('honors the allowlist on the click line and the comment-only line above', () => {
  const text = fixture(
    "it('same line', async () => {",
    "  fireEvent.click(await screen.findByRole('button', { name: /^New terminal:/ })); // aps-allow-new-terminal-race: disabled click is the assertion",
    '});',
    "it('line above', async () => {",
    "  const add = await screen.findByRole('button', { name: /^New terminal:/ });",
    '  // aps-allow-new-terminal-race: clicking a disabled + must prove it is a no-op',
    '  fireEvent.click(add);',
    '});',
  );

  assert.deepEqual(violationsOf(text), []);
});

test('requires a non-empty reason and exempts only the annotated click', () => {
  const empty = fixture(
    "it('empty reason', async () => {",
    "  fireEvent.click(await screen.findByRole('button', { name: /^New terminal:/ })); // aps-allow-new-terminal-race:",
    '});',
  );
  assert.deepEqual(
    violationsOf(empty).map(({ line }) => line),
    [lineOf(empty, 'fireEvent.click(')],
  );

  const scoped = fixture(
    "it('scoped', async () => {",
    "  fireEvent.click(await screen.findByRole('button', { name: /^New terminal:/ })); // aps-allow-new-terminal-race: first only",
    "  fireEvent.click(await screen.findByRole('button', { name: /^New terminal:/ }));",
    '});',
  );
  assert.deepEqual(
    violationsOf(scoped).map(({ line }) => line),
    [linesOf(scoped, 'fireEvent.click(')[1]],
  );
});

test('ignores decoys in comments, strings, templates, regexes, and JSX text', () => {
  const text = fixture(
    "// fireEvent.click(await screen.findByRole('button', { name: /^New terminal:/ }));",
    "const comment = \"fireEvent.click(screen.getByRole('button', { name: 'New terminal: x' }))\";",
    "const template = `fireEvent.click(await screen.findByRole('button'))`;",
    'const pattern = /fireEvent\\.click\\(screen\\.findByRole\\(/;',
    "it('decoys', async () => {",
    '  const node = <p>fireEvent.click(New terminal:) is not a click</p>;',
    '  expect(node).toBeTruthy();',
    '  expect(comment).toMatch(pattern);',
    '  expect(template).toBeTruthy();',
    '});',
  );

  assert.deepEqual(violationsOf(text), []);
});

test('ignores label-only lookups and non-toolbar buttons', () => {
  const text = fixture(
    "it('labels', async () => {",
    "  const button = await screen.findByRole('button', { name: 'New terminal: up to 4 sessions' });",
    "  expect(button).toHaveAttribute('title', 'New terminal: up to 4 sessions');",
    "  fireEvent.click(await screen.findByRole('button', { name: 'New terminal' }));",
    "  fireEvent.click(await screen.findByRole('button', { name: 'Close terminal 1' }));",
    "  fireEvent.click(screen.getByRole('button', { name: 'Close all exited terminals' }));",
    "  fireEvent.click(screen.getByRole('button', { name: 'Reconnect' }));",
    "  fireEvent.click(screen.getByRole('button', { name: 'Dismiss terminal unavailable' }));",
    '});',
  );

  assert.deepEqual(violationsOf(text), []);
});

test('fails when the readiness helper is missing or weakened', () => {
  const missing = source(
    imports,
    "it('raw', async () => {",
    "  fireEvent.click(await screen.findByRole('button', { name: /^New terminal:/ }));",
    '});',
  );
  const missingViolations = violationsOf(missing);
  assert.equal(missingViolations.length, 2);
  assert.match(missingViolations[0].message, /newTerminalButton\(\) is missing/);

  const weakened = source(
    imports,
    'async function newTerminalButton(): Promise<HTMLElement> {',
    "  return screen.getByRole('button', { name: /^New terminal:/ });",
    '}',
    "it('helper', async () => {",
    '  fireEvent.click(await newTerminalButton());',
    '});',
  );
  assert.deepEqual(
    violationsOf(weakened).map(({ line }) => line),
    [lineOf(weakened, 'async function newTerminalButton')],
  );
  assert.match(violationsOf(weakened)[0].message, /toBeEnabled\(\)/);
});

test('the CLI reports file:line, stays quiet on a clean tree, and encodes usage errors', () => {
  const badRoot = mkdtempSync(path.join(tempRoot, 'bad-'));
  try {
    const bad = fixture(
      "it('raw', async () => {",
      "  fireEvent.click(await screen.findByRole('button', { name: /^New terminal:/ }));",
      '});',
    );
    writeFixture(badRoot, bad);

    const failed = runCli(['--root', badRoot]);
    assert.equal(failed.status, 1);
    assert.equal(failed.stdout, '');
    assert.match(
      failed.stderr,
      new RegExp(
        `src/web/src/TerminalPanel\\.test\\.tsx:${lineOf(bad, 'fireEvent.click')}: toolbar \\+ clicked`,
      ),
    );
    assert.match(failed.stderr, /newTerminalButton/);

    rmSync(path.join(badRoot, 'src'), { recursive: true, force: true });
    writeFixture(
      badRoot,
      fixture(
        "it('clean', async () => {",
        '  fireEvent.click(await newTerminalButton());',
        '});',
      ),
    );

    const clean = runCli(['--root', badRoot]);
    assert.equal(clean.status, 0);
    assert.equal(clean.stdout, '');
    assert.equal(clean.stderr, '');

    const help = runCli(['--help']);
    assert.equal(help.status, 0);
    assert.match(help.stdout, /Usage: node scripts\/check-web-terminal-add\.mjs/);

    const unknown = runCli(['--nope']);
    assert.equal(unknown.status, 2);
    assert.match(unknown.stderr, /check-web-terminal-add: unknown option: --nope/);

    const missing = runCli(['--root', path.join(badRoot, 'missing')]);
    assert.equal(missing.status, 2);
    assert.match(missing.stderr, /check-web-terminal-add:/);
  } finally {
    rmSync(badRoot, { recursive: true, force: true });
  }
});

test('the current tree is clean and the npm/lint wiring is present', () => {
  assert.deepEqual(scanRepo(repoRoot), []);

  const packageJson = JSON.parse(readFileSync(path.join(repoRoot, 'package.json'), 'utf8'));
  assert.equal(
    packageJson.scripts['check:web-terminal-add'],
    'node scripts/check-web-terminal-add.mjs',
  );

  const steps = (packageJson.scripts.lint ?? '').split(' && ');
  const timerIndex = steps.indexOf('npm run --silent check:web-timer-waits');
  assert.ok(timerIndex >= 0, 'npm run lint must still invoke the timer-wait guard');
  assert.equal(
    steps[timerIndex + 1],
    'npm run --silent check:web-terminal-add',
    'npm run lint must run the toolbar + guard right after the timer-wait guard',
  );

  const template = readFileSync(path.join(repoRoot, 'deploy/ci-workflow.yml'), 'utf8');
  const published = readFileSync(path.join(repoRoot, '.github/workflows/ci.yml'), 'utf8');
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
    formatViolation({ file: target, line: 12, message: 'toolbar + clicked' }),
    'src/web/src/TerminalPanel.test.tsx:12: toolbar + clicked',
  );
});
