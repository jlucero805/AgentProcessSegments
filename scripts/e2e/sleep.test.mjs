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
    .filter((file) => SLEEP_DECLARATION.test(readFileSync(file, 'utf8')))
    .map((file) => path.relative(repoRoot, file))
    .sort();
  assert.deepEqual(definitions, [path.relative(repoRoot, helperPath)]);

  assert.match(readFileSync(helperPath, 'utf8'), /export function sleep\(ms\)/);

  const callSites = [
    ['mcp-smoke.mjs', /import \{ sleep \} from '\.\/e2e\/sleep\.mjs';/],
    ['web-stress.mjs', /import \{ sleep \} from '\.\/e2e\/sleep\.mjs';/],
    ['web-stress/hogs.mjs', /import \{ sleep \} from '\.\.\/e2e\/sleep\.mjs';/],
  ];
  for (const [file, importPattern] of callSites) {
    const source = readFileSync(path.join(scriptsRoot, file), 'utf8');
    assert.match(source, importPattern, `${file} must import the shared sleep helper`);
  }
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
