import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { sleep } from './sleep.mjs';

const repoRoot = fileURLToPath(new URL('../..', import.meta.url));
const scriptsRoot = path.join(repoRoot, 'scripts');
const helperPath = path.join(scriptsRoot, 'e2e', 'sleep.mjs');

// Function and variable declarations catch both local binding forms. Inline
// parameter defaults are copies too: a legitimate injectable default aliases
// the shared helper (`sleep = defaultSleep`), never an arrow or function body.
const SLEEP_DECLARATION =
  /(?:^|\n)[ \t]*(?:export\s+(?:default\s+)?)?(?:async\s+)?function\s+sleep\s*\(|(?:^|\n)[ \t]*(?:export\s+(?:default\s+)?)?(?:const|let|var)\s+sleep\s*=/;
const SLEEP_INLINE_DEFAULT =
  /(?:^|[\n,{])[ \t]*sleep\s*=\s*(?:async\s+)?(?:\([^)]*\)|[A-Za-z_$][\w$]*)\s*=>|(?:^|[\n,{])[ \t]*sleep\s*=\s*(?:async\s+)?function\b/;

function copiesSleep(source) {
  return SLEEP_DECLARATION.test(source) || SLEEP_INLINE_DEFAULT.test(source);
}

function walkScripts(dir) {
  const files = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) files.push(...walkScripts(full));
    else if (entry.isFile() && full.endsWith('.mjs') && !full.endsWith('.test.mjs')) {
      files.push(full);
    }
  }
  return files;
}

test('resolves after the timer with the requested delay', async (t) => {
  const realSetTimeout = globalThis.setTimeout;
  const delays = [];
  t.mock.method(globalThis, 'setTimeout', (callback, ms) => {
    delays.push(ms);
    return realSetTimeout(callback, 0);
  });

  let settled = false;
  const pending = sleep(25).then(() => {
    settled = true;
  });

  assert.equal(settled, false);
  assert.deepEqual(delays, [25]);
  await pending;
  assert.equal(settled, true);
});

test('sleep is declared only in scripts/e2e/sleep.mjs and imported by every former copy', () => {
  const scripts = walkScripts(scriptsRoot);

  const definitions = scripts
    .filter((file) => copiesSleep(readFileSync(file, 'utf8')))
    .map((file) => path.relative(repoRoot, file))
    .sort();
  assert.deepEqual(definitions, [path.relative(repoRoot, helperPath)]);

  assert.match(readFileSync(helperPath, 'utf8'), /export function sleep\(ms\)/);

  const callSites = [
    ['mcp-smoke.mjs', /import \{ sleep \} from '\.\/e2e\/sleep\.mjs';/],
    ['web-stress.mjs', /import \{ sleep \} from '\.\/e2e\/sleep\.mjs';/],
    ['web-stress/hogs.mjs', /import \{ sleep \} from '\.\.\/e2e\/sleep\.mjs';/],
    ['screenshots.mjs', /import \{ sleep \} from '\.\/e2e\/sleep\.mjs';/],
    [
      'e2e/wait-for.mjs',
      /import \{ sleep as defaultSleep \} from '\.\/sleep\.mjs';/,
      /sleep = defaultSleep,/,
    ],
    [
      'e2e/screenshot-fonts.mjs',
      /import \{ sleep as defaultSleep \} from '\.\/sleep\.mjs';/,
      /sleep = defaultSleep,/,
    ],
  ];
  for (const [file, importPattern, defaultPattern] of callSites) {
    const source = readFileSync(path.join(scriptsRoot, file), 'utf8');
    assert.match(source, importPattern, `${file} must import the shared sleep helper`);
    if (defaultPattern) {
      assert.match(source, defaultPattern, `${file} must default sleep to the shared helper`);
    }
  }

  const screenshots = readFileSync(path.join(scriptsRoot, 'screenshots.mjs'), 'utf8');
  assert.doesNotMatch(screenshots, /\bfunction\s+settle\s*\(/, 'screenshots must not restore settle');
});

test('the guard matches every sleep declaration form and ignores lookalikes', () => {
  const declarations = [
    'function sleep(ms) {}',
    'async function sleep(ms) {}',
    'export function sleep(ms) {}',
    'export default function sleep(ms) {}',
    'export async function sleep(ms) {}',
    'const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));',
    'export const sleep = (ms) => 1;',
    'let sleep = () => {};',
    'var sleep = () => {};',
    'sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),',
    'sleep = async (ms) => new Promise((resolve) => setTimeout(resolve, ms)),',
    'sleep = function (ms) { return new Promise((resolve) => setTimeout(resolve, ms)); },',
    'sleep = async function (ms) { return new Promise((resolve) => setTimeout(resolve, ms)); },',
    'sleep =\n      (ms) => new Promise((resolve) => setTimeout(resolve, ms)),',
    'const { sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)) } = options;',
  ];
  for (const source of declarations) {
    assert.ok(copiesSleep(source), `declaration not matched: ${source}`);
  }

  const lookalikes = [
    'function waitForSleep(ms) {}',
    'const sleepMs = 10;',
    'const mySleep = () => {};',
    'client.sleep = 1;',
    'client.sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));',
    'await sleep(10);',
    'sleep = injectedSleep,',
    'sleep = defaultSleep,',
    'sleep: clock.sleep,',
    '// function sleep(ms) {}',
    '// const sleep = () => {};',
    '// sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));',
    '/*\n * sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));\n */',
  ];
  for (const source of lookalikes) {
    assert.ok(!copiesSleep(source), `lookalike matched: ${source}`);
  }
});
