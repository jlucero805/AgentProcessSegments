import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { sleep } from './sleep.mjs';

const repoRoot = fileURLToPath(new URL('../..', import.meta.url));
const scriptsRoot = path.join(repoRoot, 'scripts');
const helperPath = path.join(scriptsRoot, 'e2e', 'sleep.mjs');

// Function and variable declarations catch both current forms without matching
// call sites or the injectable `sleep = ...` parameter defaults in wait-for and
// screenshot-fonts.
const SLEEP_DECLARATION =
  /(?:^|\n)[ \t]*(?:export\s+(?:default\s+)?)?(?:async\s+)?function\s+sleep\s*\(|(?:^|\n)[ \t]*(?:export\s+(?:default\s+)?)?(?:const|let|var)\s+sleep\s*=/;

// A raw timer delay outside `sleep.mjs` re-splits the helper even under a
// different name (`settle`, `delay`, or an inline parameter default). Timer
// races and fail-fast guards stay allowed because they are not sleep promises.
const RAW_DELAY_PROMISE =
  /new\s+Promise\s*\(\s*(?:\(\s*resolve\s*\)|resolve)\s*=>\s*setTimeout\s*\(\s*resolve\s*,/;
const TIMER_PROMISE_IMPORT =
  /(?:^|\n)[ \t]*(?:import|export)[^\n]*from[ \t]*['"](?:node:)?timers\/promises['"];/;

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

function scanRawDelayOffenders(root, { skip = [] } = {}) {
  const skipped = new Set(skip.map((file) => path.resolve(file)));
  const offenders = [];
  for (const file of walkScripts(root)) {
    const resolved = path.resolve(file);
    if (skipped.has(resolved)) continue;
    const source = readFileSync(resolved, 'utf8');
    if (RAW_DELAY_PROMISE.test(source) || TIMER_PROMISE_IMPORT.test(source)) {
      offenders.push(path.relative(root, resolved));
    }
  }
  return offenders;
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
    .filter((file) => SLEEP_DECLARATION.test(readFileSync(file, 'utf8')))
    .map((file) => path.relative(repoRoot, file))
    .sort();
  assert.deepEqual(definitions, [path.relative(repoRoot, helperPath)]);

  assert.match(readFileSync(helperPath, 'utf8'), /export function sleep\(ms\)/);

  const callSites = [
    ['mcp-smoke.mjs', /import \{ sleep \} from '\.\/e2e\/sleep\.mjs';/],
    ['web-stress.mjs', /import \{ sleep \} from '\.\/e2e\/sleep\.mjs';/],
    ['web-stress/hogs.mjs', /import \{ sleep \} from '\.\.\/e2e\/sleep\.mjs';/],
    ['e2e/wait-for.mjs', /import \{ sleep as \w+ \} from '\.\/sleep\.mjs';/],
    ['e2e/screenshot-fonts.mjs', /import \{ sleep as \w+ \} from '\.\/sleep\.mjs';/],
    ['screenshots.mjs', /import \{ sleep \} from '\.\/e2e\/sleep\.mjs';/],
    ['grant-github-scope.mjs', /import \{ sleep \} from '\.\/e2e\/sleep\.mjs';/],
  ];
  for (const [file, importPattern] of callSites) {
    const source = readFileSync(path.join(scriptsRoot, file), 'utf8');
    assert.match(source, importPattern, `${file} must import the shared sleep helper`);
  }
});

test('raw timer delays live only in scripts/e2e/sleep.mjs', () => {
  assert.deepEqual(scanRawDelayOffenders(scriptsRoot, { skip: [helperPath] }), []);
  assert.match(readFileSync(helperPath, 'utf8'), RAW_DELAY_PROMISE);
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
  ];
  for (const source of declarations) {
    assert.ok(SLEEP_DECLARATION.test(source), `declaration not matched: ${source}`);
  }

  const lookalikes = [
    'function waitForSleep(ms) {}',
    'const sleepMs = 10;',
    'const mySleep = () => {};',
    'client.sleep = 1;',
    'await sleep(10);',
    '// function sleep(ms) {}',
    '// const sleep = () => {};',
    '    sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),',
  ];
  for (const source of lookalikes) {
    assert.ok(!SLEEP_DECLARATION.test(source), `lookalike matched: ${source}`);
  }
});

test('the raw-delay guard catches timer sleeps and timer-promise imports but not timeout guards', () => {
  const blocked = [
    'return new Promise((resolve) => setTimeout(resolve, ms));',
    'const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));',
    'return new Promise(resolve => setTimeout(resolve, 25));',
    "import { setTimeout as delay } from 'node:timers/promises';",
    "import { setTimeout as wait } from 'timers/promises';",
  ];
  for (const source of blocked) {
    assert.ok(
      RAW_DELAY_PROMISE.test(source) || TIMER_PROMISE_IMPORT.test(source),
      `raw delay not matched: ${source}`,
    );
  }

  const allowed = [
    "const timer = setTimeout(() => reject(new Error('timed out')), 1000);",
    'new Promise((resolve) => { timer = setTimeout(() => resolve(true), 100); });',
    "import { sleep } from './sleep.mjs';",
    'await sleep(300);',
  ];
  for (const source of allowed) {
    assert.ok(!RAW_DELAY_PROMISE.test(source), `timer guard matched: ${source}`);
    assert.ok(!TIMER_PROMISE_IMPORT.test(source), `import guard matched: ${source}`);
  }
});
