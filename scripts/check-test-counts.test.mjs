// Guards the checker that keeps the documented Vitest totals honest. The checker
// itself runs the real suites and cannot run inside Vitest, so its parsing, comparison,
// and rewrite rules are exercised here through the pure exports. Fixture-backed update
// cases prove `--update` bootstraps disk file counts before measuring without running a
// suite, and subprocess cases keep the real CLI behavior honest.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { after, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  applyCounts,
  bootstrapDocs,
  consistencyProblems,
  DOCS,
  fileCounts,
  main,
  measuredProblems,
  parseDoc,
} from './check-test-counts.mjs';
import { testTmpDir } from './test-tmp.mjs';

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

const tempRoots = [];

after(() => {
  for (const root of tempRoots) rmSync(root, { recursive: true, force: true });
});

/** Write one file under a throwaway repo root, creating parent directories. */
function writeFixtureFile(root, relative, text) {
  const absolute = path.join(root, relative);
  mkdirSync(path.dirname(absolute), { recursive: true });
  writeFileSync(absolute, text);
}

/**
 * A throwaway repo with the three quoted docs and the requested number of test files.
 * `counts` is what the docs quote; `disk` is how many test files actually exist.
 */
function makeFixture({
  counts = { total: 15, server: 10, serverFiles: 1, web: 5, webFiles: 1 },
  disk = { serverFiles: 2, webFiles: 2 },
  docTexts = {
    'AGENTS.md': docText(counts),
    'README.md': docText(counts).split('\n')[0],
    'docs/02-status.md': docText(counts).split('\n')[0],
  },
} = {}) {
  const root = testTmpDir('aps-test-counts-');
  tempRoots.push(root);
  for (let index = 0; index < disk.serverFiles; index += 1) {
    writeFixtureFile(root, `src/server/test/case-${index}.test.ts`, '');
  }
  for (let index = 0; index < disk.webFiles; index += 1) {
    writeFixtureFile(root, `src/web/src/case-${index}.test.tsx`, '');
  }
  for (const [file, text] of Object.entries(docTexts)) {
    writeFixtureFile(root, file, `${text}\n`);
  }
  return root;
}

function fixtureDocTexts(root) {
  return DOCS.map((file) => readFileSync(path.join(root, file), 'utf8'));
}

/** Collect the strings a script writes through an injected stdout/stderr. */
function capture() {
  const chunks = [];
  return {
    write: (chunk) => chunks.push(String(chunk)),
    text: () => chunks.join('\n'),
  };
}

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

test('bootstrapDocs rewrites only the file counts and reports changed docs', () => {
  const { docs: next, changed } = bootstrapDocs(docs(), { serverFiles: 69, webFiles: 43 });

  assert.deepEqual(
    changed.map((doc) => doc.file),
    ['AGENTS.md', 'README.md', 'docs/02-status.md'],
  );
  for (const doc of next) {
    assert.equal(doc.counts.server, CURRENT.server);
    assert.equal(doc.counts.web, CURRENT.web);
    assert.equal(doc.counts.total, CURRENT.total);
    assert.equal(doc.counts.serverFiles, 69);
    assert.equal(doc.counts.webFiles, 43);
  }
  assert.match(next[0].text, /1348 server across 69 files/);
  assert.match(next[0].text, /658 web across 43 files/);
  assert.deepEqual(consistencyProblems(next, { serverFiles: 69, webFiles: 43 }), []);
});

test('bootstrapDocs normalizes case drift, derived total, comment, and files across docs', () => {
  const drifted = [
    parseDoc(
      'AGENTS.md',
      docText({ ...CURRENT, total: 2007 }, { server: 1347, web: 658 }),
    ),
    parseDoc(
      'README.md',
      docText({ ...CURRENT, server: 1349, web: 659, total: 2008 }).split('\n')[0],
    ),
    parseDoc(
      'docs/02-status.md',
      `${docText({ ...CURRENT, total: 2005 }).split('\n')[0]}\nKeep this prose.\n`,
    ),
  ];
  const disk = { serverFiles: 69, webFiles: 43 };
  const { docs: next, changed } = bootstrapDocs(drifted, disk);
  const expected = { ...CURRENT, serverFiles: 69, webFiles: 43 };

  assert.deepEqual(
    changed.map((doc) => doc.file),
    ['AGENTS.md', 'README.md', 'docs/02-status.md'],
  );
  for (const doc of next) {
    assert.deepEqual(doc.counts, expected);
  }
  assert.deepEqual(next[0].command, { server: CURRENT.server, web: CURRENT.web });
  assert.match(next[2].text, /Keep this prose\./);
  assert.deepEqual(consistencyProblems(next, disk), []);
});

test('--update normalizes disk file counts before measuring, then writes measured totals', () => {
  const counts = { total: 15, server: 10, serverFiles: 1, web: 5, webFiles: 1 };
  const disk = { serverFiles: 2, webFiles: 2 };
  const measured = { total: 17, server: 11, serverFiles: 2, web: 6, webFiles: 2 };
  const fixture = makeFixture({ counts, disk });
  const stdout = capture();
  const stderr = capture();
  let sawBootstrap = false;

  const code = main(['--update'], {
    repoRoot: fixture,
    measure: () => {
      sawBootstrap = true;
      const current = DOCS.map((file) =>
        parseDoc(file, readFileSync(path.join(fixture, file), 'utf8')),
      );
      assert.deepEqual(
        current.map((doc) => doc.counts.serverFiles),
        [2, 2, 2],
      );
      assert.deepEqual(
        current.map((doc) => doc.counts.webFiles),
        [2, 2, 2],
      );
      assert.deepEqual(
        current.map((doc) => doc.counts.server),
        [10, 10, 10],
      );
      assert.deepEqual(consistencyProblems(current, disk), []);
      return measured;
    },
    stdout: stdout.write,
    stderr: stderr.write,
  });

  assert.equal(code, 0, stderr.text());
  assert.equal(sawBootstrap, true);
  assert.match(
    stdout.text(),
    /normalized doc counts in AGENTS\.md, README\.md, docs\/02-status\.md/,
  );
  for (const file of DOCS) {
    const doc = parseDoc(file, readFileSync(path.join(fixture, file), 'utf8'));
    assert.deepEqual(doc.counts, measured);
  }
  const agents = parseDoc(
    'AGENTS.md',
    readFileSync(path.join(fixture, 'AGENTS.md'), 'utf8'),
  );
  assert.deepEqual(agents.command, { server: measured.server, web: measured.web });
});

test('--update lowers stale file counts when a test file was removed', () => {
  const counts = { total: 15, server: 10, serverFiles: 2, web: 5, webFiles: 2 };
  const disk = { serverFiles: 1, webFiles: 1 };
  const measured = { total: 13, server: 9, serverFiles: 1, web: 4, webFiles: 1 };
  const fixture = makeFixture({ counts, disk });
  const stdout = capture();
  const stderr = capture();
  let sawBootstrap = false;

  const code = main(['--update'], {
    repoRoot: fixture,
    measure: () => {
      sawBootstrap = true;
      const current = DOCS.map((file) =>
        parseDoc(file, readFileSync(path.join(fixture, file), 'utf8')),
      );
      assert.deepEqual(
        current.map((doc) => doc.counts.serverFiles),
        [1, 1, 1],
      );
      assert.deepEqual(
        current.map((doc) => doc.counts.webFiles),
        [1, 1, 1],
      );
      assert.deepEqual(
        current.map((doc) => doc.counts.server),
        [10, 10, 10],
      );
      assert.deepEqual(consistencyProblems(current, disk), []);
      return measured;
    },
    stdout: stdout.write,
    stderr: stderr.write,
  });

  assert.equal(code, 0, stderr.text());
  assert.equal(sawBootstrap, true);
  assert.equal(stderr.text(), '');
  assert.match(
    stdout.text(),
    /normalized doc counts in AGENTS\.md, README\.md, docs\/02-status\.md/,
  );
  for (const file of DOCS) {
    const doc = parseDoc(file, readFileSync(path.join(fixture, file), 'utf8'));
    assert.deepEqual(doc.counts, measured);
    assert.doesNotMatch(doc.text, /2 server across 2 files|2 web across 2 files/);
  }
  const agents = parseDoc(
    'AGENTS.md',
    readFileSync(path.join(fixture, 'AGENTS.md'), 'utf8'),
  );
  assert.deepEqual(agents.command, { server: measured.server, web: measured.web });
});

test('--update heals cross-doc case drift and stale AGENTS fields before measuring', () => {
  const counts = { total: 15, server: 10, serverFiles: 1, web: 5, webFiles: 1 };
  const disk = { serverFiles: 2, webFiles: 2 };
  const measured = { total: 18, server: 12, serverFiles: 2, web: 6, webFiles: 2 };
  const fixture = makeFixture({
    counts,
    disk,
    docTexts: {
      'AGENTS.md': docText({ ...counts, total: 17 }, { server: 9, web: 5 }),
      'README.md': docText({ ...counts, server: 11, web: 6, total: 17 }).split('\n')[0],
      'docs/02-status.md': docText({ ...counts, total: 16 }).split('\n')[0],
    },
  });
  const expected = { total: 15, server: 10, serverFiles: 2, web: 5, webFiles: 2 };
  const stdout = capture();
  const stderr = capture();
  let sawNormalized = false;

  const code = main(['--update'], {
    repoRoot: fixture,
    measure: () => {
      sawNormalized = true;
      const current = DOCS.map((file) =>
        parseDoc(file, readFileSync(path.join(fixture, file), 'utf8')),
      );
      for (const doc of current) assert.deepEqual(doc.counts, expected);
      assert.deepEqual(current[0].command, { server: 10, web: 5 });
      assert.deepEqual(consistencyProblems(current, disk), []);
      return measured;
    },
    stdout: stdout.write,
    stderr: stderr.write,
  });

  assert.equal(code, 0, stderr.text());
  assert.equal(sawNormalized, true);
  assert.equal(stderr.text(), '');
  assert.match(
    stdout.text(),
    /normalized doc counts in AGENTS\.md, README\.md, docs\/02-status\.md/,
  );
  for (const file of DOCS) {
    const doc = parseDoc(file, readFileSync(path.join(fixture, file), 'utf8'));
    assert.deepEqual(doc.counts, measured);
  }
  const agents = parseDoc(
    'AGENTS.md',
    readFileSync(path.join(fixture, 'AGENTS.md'), 'utf8'),
  );
  assert.deepEqual(agents.command, { server: measured.server, web: measured.web });
});

test('--update derives AGENTS total and comment from server and web before measuring', () => {
  const counts = { total: 15, server: 10, serverFiles: 1, web: 5, webFiles: 1 };
  const disk = { serverFiles: 1, webFiles: 1 };
  const measured = { total: 16, server: 10, serverFiles: 1, web: 6, webFiles: 1 };
  const fixture = makeFixture({
    counts,
    disk,
    docTexts: {
      'AGENTS.md': docText({ ...counts, total: 99 }, { server: 10, web: 4 }),
      'README.md': docText(counts).split('\n')[0],
      'docs/02-status.md': docText(counts).split('\n')[0],
    },
  });
  const stdout = capture();
  const stderr = capture();
  let sawNormalized = false;

  const code = main(['--update'], {
    repoRoot: fixture,
    measure: () => {
      sawNormalized = true;
      const current = DOCS.map((file) =>
        parseDoc(file, readFileSync(path.join(fixture, file), 'utf8')),
      );
      for (const doc of current) assert.deepEqual(doc.counts, counts);
      assert.deepEqual(current[0].command, { server: 10, web: 5 });
      assert.deepEqual(consistencyProblems(current, disk), []);
      return measured;
    },
    stdout: stdout.write,
    stderr: stderr.write,
  });

  assert.equal(code, 0, stderr.text());
  assert.equal(sawNormalized, true);
  assert.equal(stderr.text(), '');
  assert.match(stdout.text(), /normalized doc counts in AGENTS\.md\n/);
  for (const file of DOCS) {
    const doc = parseDoc(file, readFileSync(path.join(fixture, file), 'utf8'));
    assert.deepEqual(doc.counts, measured);
  }
});

test('--update keeps normalized docs and exits 2 when a suite fails', () => {
  const counts = { total: 15, server: 10, serverFiles: 1, web: 5, webFiles: 1 };
  const disk = { serverFiles: 2, webFiles: 2 };
  const expected = { total: 15, server: 10, serverFiles: 2, web: 5, webFiles: 2 };
  const fixture = makeFixture({
    counts,
    disk,
    docTexts: {
      'AGENTS.md': docText(counts),
      'README.md': docText({ ...counts, server: 11, web: 6, total: 17 }).split('\n')[0],
      'docs/02-status.md': docText(counts).split('\n')[0],
    },
  });
  const stdout = capture();
  const stderr = capture();

  const code = main(['--update'], {
    repoRoot: fixture,
    measure: () => {
      throw new Error('server: suite exited 1');
    },
    stdout: stdout.write,
    stderr: stderr.write,
  });

  assert.equal(code, 2);
  assert.match(stderr.text(), /check-test-counts: server: suite exited 1/);
  assert.match(
    stdout.text(),
    /normalized doc counts in AGENTS\.md, README\.md, docs\/02-status\.md/,
  );
  assert.doesNotMatch(stdout.text(), /updated .* doc\(s\)/);
  for (const file of DOCS) {
    const doc = parseDoc(file, readFileSync(path.join(fixture, file), 'utf8'));
    assert.deepEqual(doc.counts, expected);
  }
  const agents = parseDoc(
    'AGENTS.md',
    readFileSync(path.join(fixture, 'AGENTS.md'), 'utf8'),
  );
  assert.deepEqual(agents.command, { server: expected.server, web: expected.web });
});

test('--update refuses a missing quoted line before measuring or writing', () => {
  const counts = { total: 15, server: 10, serverFiles: 1, web: 5, webFiles: 1 };
  const fixture = makeFixture({
    counts,
    disk: { serverFiles: 1, webFiles: 1 },
    docTexts: {
      'AGENTS.md': docText(counts),
      'README.md': 'This README dropped its test totals.',
      'docs/02-status.md': docText(counts).split('\n')[0],
    },
  });
  const before = fixtureDocTexts(fixture);
  const stdout = capture();
  const stderr = capture();
  let measured = false;

  const code = main(['--update'], {
    repoRoot: fixture,
    measure: () => {
      measured = true;
      return counts;
    },
    stdout: stdout.write,
    stderr: stderr.write,
  });

  assert.equal(code, 2);
  assert.equal(measured, false);
  assert.match(
    stderr.text(),
    /cannot update: README\.md is missing: total vitest cases, server cases and files, web cases and files/,
  );
  assert.match(stderr.text(), /add the missing quoted line by hand/);
  assert.deepEqual(fixtureDocTexts(fixture), before);
});

test('a second --update is a no-op', () => {
  const counts = { total: 15, server: 10, serverFiles: 1, web: 5, webFiles: 1 };
  const disk = { serverFiles: 2, webFiles: 2 };
  const measured = { total: 17, server: 11, serverFiles: 2, web: 6, webFiles: 2 };
  const fixture = makeFixture({ counts, disk });
  const writes = [];
  const writeFile = (file, text) => {
    writes.push(path.relative(fixture, file));
    writeFileSync(file, text);
  };
  const options = {
    repoRoot: fixture,
    measure: () => measured,
    writeFile,
    stdout: capture().write,
    stderr: capture().write,
  };

  assert.equal(main(['--update'], options), 0);
  assert.ok(writes.length > 0, 'the first run must write the refreshed docs');

  writes.length = 0;
  const stdout = capture();
  const stderr = capture();
  assert.equal(main(['--update'], { ...options, stdout: stdout.write, stderr: stderr.write }), 0);
  assert.deepEqual(writes, []);
  assert.match(stdout.text(), /docs already current/);
  assert.doesNotMatch(stdout.text(), /normalized doc counts/);
  assert.equal(stderr.text(), '');
});

test('--docs-only and default mode leave cross-doc drift untouched', () => {
  const counts = { total: 15, server: 10, serverFiles: 1, web: 5, webFiles: 1 };
  const disk = { serverFiles: 1, webFiles: 1 };
  const fixture = makeFixture({
    counts,
    disk,
    docTexts: {
      'AGENTS.md': docText(counts),
      'README.md': docText({ ...counts, server: 11, web: 6, total: 17 }).split('\n')[0],
      'docs/02-status.md': docText(counts).split('\n')[0],
    },
  });
  const before = fixtureDocTexts(fixture);
  let docsOnlyMeasured = false;
  const docsOnlyOut = capture();
  const docsOnlyErr = capture();

  const docsOnlyCode = main(['--docs-only'], {
    repoRoot: fixture,
    measure: () => {
      docsOnlyMeasured = true;
      return counts;
    },
    stdout: docsOnlyOut.write,
    stderr: docsOnlyErr.write,
  });

  assert.equal(docsOnlyCode, 1);
  assert.equal(docsOnlyMeasured, false);
  assert.match(
    docsOnlyErr.text(),
    /README\.md says server=11, AGENTS\.md says 10/,
  );
  assert.equal(docsOnlyOut.text(), '');
  assert.deepEqual(fixtureDocTexts(fixture), before);

  let defaultMeasured = false;
  const defaultOut = capture();
  const defaultErr = capture();
  const defaultCode = main([], {
    repoRoot: fixture,
    measure: () => {
      defaultMeasured = true;
      return counts;
    },
    writeFile: () => {
      throw new Error('default mode must not write');
    },
    stdout: defaultOut.write,
    stderr: defaultErr.write,
  });

  assert.equal(defaultCode, 1);
  assert.equal(defaultMeasured, true);
  assert.match(
    defaultErr.text(),
    /README\.md: server cases documented 11, measured 10/,
  );
  assert.deepEqual(fixtureDocTexts(fixture), before);
});

test('--help exits 0 without reading docs, measuring, or writing', () => {
  const stdout = capture();
  const stderr = capture();
  let measured = false;
  let wrote = false;

  const code = main(['--help'], {
    repoRoot: path.join(repoRoot, 'does-not-exist'),
    measure: () => {
      measured = true;
      return CURRENT;
    },
    writeFile: () => {
      wrote = true;
    },
    stdout: stdout.write,
    stderr: stderr.write,
  });

  assert.equal(code, 0);
  assert.match(stdout.text(), /^Usage:/);
  assert.equal(stderr.text(), '');
  assert.equal(measured, false);
  assert.equal(wrote, false);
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
