// Guards the checker that keeps the documented Vitest totals honest. The checker
// itself runs the real suites and cannot run inside Vitest, so its parsing, comparison,
// and rewrite rules are exercised here through the pure exports, and one subprocess
// case proves `--docs-only` passes on the real tree.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  applyCounts,
  consistencyProblems,
  fileCounts,
  measuredProblems,
  parseDoc,
} from './check-test-counts.mjs';

const repoRoot = path.resolve(fileURLToPath(new URL('..', import.meta.url)));
const script = path.join(repoRoot, 'scripts/check-test-counts.mjs');

const CURRENT = Object.freeze({
  total: 2006,
  server: 1348,
  serverFiles: 68,
  web: 658,
  webFiles: 42,
});

/** The two quoted lines as the docs write them. */
function docText(counts = CURRENT, comment = { server: counts.server, web: counts.web }) {
  return [
    `- ${counts.total} vitest cases: ${counts.server} server across ${counts.serverFiles} ` +
      `files and ${counts.web} web across ${counts.webFiles} files, all green.`,
    `npm test                       # ${comment.server} server + ${comment.web} web, the gate`,
  ].join('\n');
}

/** AGENTS.md carries the npm test comment; the other two docs quote only the totals. */
function docs(counts = CURRENT, comment) {
  return [
    parseDoc('AGENTS.md', docText(counts, comment)),
    parseDoc('README.md', docText(counts).split('\n')[0]),
    parseDoc('docs/02-status.md', docText(counts).split('\n')[0]),
  ];
}

const DISK = Object.freeze({ serverFiles: CURRENT.serverFiles, webFiles: CURRENT.webFiles });

test('parses the five quoted numbers and the npm test comment', () => {
  const doc = parseDoc('AGENTS.md', docText());
  assert.deepEqual(doc.counts, CURRENT);
  assert.deepEqual(doc.command, { server: CURRENT.server, web: CURRENT.web });
  assert.deepEqual(doc.missing, []);
});

test('reports missing quoted numbers instead of guessing zero', () => {
  const doc = parseDoc('README.md', 'The docs say nothing about test totals.\n');
  assert.deepEqual(doc.missing, [
    'total vitest cases',
    'server cases and files',
    'web cases and files',
  ]);
  assert.deepEqual(doc.counts, {
    total: null,
    server: null,
    serverFiles: null,
    web: null,
    webFiles: null,
  });

  const problems = consistencyProblems([parseDoc('README.md', 'no totals')], DISK);
  assert.deepEqual(problems, [
    'README.md is missing: total vitest cases, server cases and files, web cases and files',
  ]);
});

test('current docs add up, agree, and match the files on disk', () => {
  assert.deepEqual(consistencyProblems(docs(), DISK), []);
});

test('flags one doc quoting a different web count', () => {
  const drifted = docs();
  drifted[1] = parseDoc('README.md', docText({ ...CURRENT, web: 651 }).split('\n')[0]);
  const problems = consistencyProblems(drifted, DISK);
  assert.ok(
    problems.includes('README.md says web=651, AGENTS.md says 658'),
    problems.join('\n'),
  );
});

test('flags a total that does not add up', () => {
  const problems = consistencyProblems([parseDoc('AGENTS.md', docText({ ...CURRENT, total: 2007 }))], DISK);
  assert.ok(
    problems.includes('AGENTS.md total 2007 != 1348 + 658'),
    problems.join('\n'),
  );
});

test('flags file counts that are not on disk', () => {
  const problems = consistencyProblems(docs(), { serverFiles: 67, webFiles: 41 });
  assert.ok(
    problems.includes('AGENTS.md says 68 server files; disk has 67'),
    problems.join('\n'),
  );
  assert.ok(
    problems.includes('docs/02-status.md says 42 web files; disk has 41'),
    problems.join('\n'),
  );
});

test('flags a stale npm test comment and a missing one', () => {
  const stale = consistencyProblems(docs(CURRENT, { server: 1347, web: 658 }), DISK);
  assert.ok(
    stale.includes('AGENTS.md npm test comment says 1347 server + 658 web; totals say 1348 + 658'),
    stale.join('\n'),
  );

  const missing = consistencyProblems(
    [parseDoc('AGENTS.md', docText().split('\n')[0])],
    DISK,
  );
  assert.ok(missing.includes('AGENTS.md is missing: npm test comment'), missing.join('\n'));
});

test('compares every quoted number against a real run', () => {
  const measured = { ...CURRENT, total: 2007, server: 1349 };
  const problems = measuredProblems(docs(), measured);
  assert.deepEqual(problems, [
    'AGENTS.md: total vitest cases documented 2006, measured 2007',
    'AGENTS.md: server cases documented 1348, measured 1349',
    'README.md: total vitest cases documented 2006, measured 2007',
    'README.md: server cases documented 1348, measured 1349',
    'docs/02-status.md: total vitest cases documented 2006, measured 2007',
    'docs/02-status.md: server cases documented 1348, measured 1349',
    'AGENTS.md: npm test comment documented 1348 server + 658 web, measured 1349 + 658',
  ]);
});

test('a real run that matches the docs has no problems', () => {
  assert.deepEqual(measuredProblems(docs(), CURRENT), []);
});

test('rewrites the numbers and comment without touching the prose', () => {
  const text = `${docText()}\nKeep this sentence exactly as it is.\n`;
  const next = applyCounts(parseDoc('AGENTS.md', text), {
    ...CURRENT,
    total: 2007,
    server: 1349,
    web: 659,
  });

  assert.equal(next, `${docText({ ...CURRENT, total: 2007, server: 1349, web: 659 })}\nKeep this sentence exactly as it is.\n`);
  assert.match(next, /Keep this sentence exactly as it is\./);
});

test('rewriting the current numbers is a no-op', () => {
  const doc = parseDoc('AGENTS.md', docText());
  assert.equal(applyCounts(doc, CURRENT), doc.text);
});

test('counts the same test files the docs quote', () => {
  const counts = fileCounts(repoRoot);
  const doc = parseDoc('AGENTS.md', readFileSync(path.join(repoRoot, 'AGENTS.md'), 'utf8'));
  assert.equal(doc.counts.serverFiles, counts.serverFiles);
  assert.equal(doc.counts.webFiles, counts.webFiles);
});

test('the real docs pass --docs-only', () => {
  const result = spawnSync(process.execPath, [script, '--docs-only'], {
    cwd: repoRoot,
    encoding: 'utf8',
  });
  assert.equal(result.status, 0, result.stderr || result.stdout);
  assert.equal(result.stderr, '');
});

test('rejects an unknown option with exit code 2', () => {
  const result = spawnSync(process.execPath, [script, '--nope'], {
    cwd: repoRoot,
    encoding: 'utf8',
  });
  assert.equal(result.status, 2);
  assert.match(result.stderr, /unknown option: --nope/);
});

test('package.json and both CI workflows run the check after npm test', () => {
  const pkg = JSON.parse(readFileSync(path.join(repoRoot, 'package.json'), 'utf8'));
  assert.equal(pkg.scripts['check:test-counts'], 'node scripts/check-test-counts.mjs');

  for (const file of ['.github/workflows/ci.yml', 'deploy/ci-workflow.yml']) {
    const workflow = readFileSync(path.join(repoRoot, file), 'utf8');
    const testAt = workflow.indexOf('      - run: npm test\n');
    const checkAt = workflow.indexOf('      - run: npm run check:test-counts\n');
    assert.ok(testAt >= 0, `${file} must still run npm test`);
    assert.ok(checkAt > testAt, `${file} must run check:test-counts after npm test`);
  }
});
