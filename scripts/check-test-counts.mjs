#!/usr/bin/env node
// Verify the Vitest totals quoted in AGENTS.md, README.md, and docs/02-status.md.
//
//   npm run check:test-counts                # run both suites, compare, exit 1 on drift
//   npm run check:test-counts -- --docs-only # cross-doc agreement and file counts only
//   npm run check:test-counts -- --update    # normalize doc counts, run both
//                                            # suites, and rewrite the totals
//
// npm swallows bare flags, so npm invocations need the `--` separator; direct
// `node scripts/check-test-counts.mjs --update` also works.
//
// `--update` makes all three docs internally consistent before starting either suite:
// it takes AGENTS.md's server and web case counts, derives their total, applies the
// on-disk file counts, and rewrites every doc and the AGENTS.md npm test comment to
// match. Otherwise cross-doc drift or a stale file count trips `doc-counts.test.ts`
// first, and the refresh never runs. The suites then supply the real totals; the guard
// itself stays strict.
//
// `src/server/test/doc-counts.test.ts` cannot know case counts without running Vitest,
// and `vitest list --json` undercounts because runtime-generated cases are not listed
// (1306 server / 655 web on the tree that introduced this script), so the case half of
// the guard lives here and runs as a CI step. `--docs-only` stays cheap enough for the
// node:test guard that `npm test` already runs.
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { SUITES } from './web-stress/suites.mjs';
import { readResults } from './web-stress/results.mjs';

const root = fileURLToPath(new URL('..', import.meta.url));

export const DOCS = Object.freeze(['AGENTS.md', 'README.md', 'docs/02-status.md']);

const TOTAL = /(\d+)(\s+vitest cases)/;
const SERVER = /(\d+)(\s+server\s+(?:cases\s+)?across\s+)(\d+)(\s+files)/;
const WEB = /(\d+)(\s+web\s+(?:cases\s+)?across\s+)(\d+)(\s+files)/;
const COMMAND = /(npm test\s+#\s+)(\d+)(\s+server \+ )(\d+)(\s+web)/;

export const FIELDS = Object.freeze({
  total: 'total vitest cases',
  server: 'server cases',
  serverFiles: 'server files',
  web: 'web cases',
  webFiles: 'web files',
});

const USAGE = `Usage: node scripts/check-test-counts.mjs [--docs-only | --update] [--help]

  (no flags)   run the server and web suites and compare their case counts with the
               totals quoted in ${DOCS.join(', ')} and the AGENTS.md npm test comment
  --docs-only  check only that the three docs agree, add up, match the test files on
               disk, and keep the npm test comment in step; runs no tests
  --update     make the three docs consistent first (AGENTS.md case counts, derived
               total, and on-disk file counts), then run both suites and rewrite the
               five quoted numbers and the npm test comment from the measured totals
  --help       print this message

Exit codes: 0 current, 1 drift (one line per mismatch), 2 usage or tool failure.`;

/** Split one doc into the five quoted numbers, the npm test comment, and what is missing. */
export function parseDoc(file, text) {
  const counts = { total: null, server: null, serverFiles: null, web: null, webFiles: null };
  const missing = [];

  const total = TOTAL.exec(text);
  if (total) counts.total = Number(total[1]);
  else missing.push('total vitest cases');

  const server = SERVER.exec(text);
  if (server) {
    counts.server = Number(server[1]);
    counts.serverFiles = Number(server[3]);
  } else missing.push('server cases and files');

  const web = WEB.exec(text);
  if (web) {
    counts.web = Number(web[1]);
    counts.webFiles = Number(web[3]);
  } else missing.push('web cases and files');

  const command = COMMAND.exec(text);
  return {
    file,
    text,
    counts,
    missing,
    command: command ? { server: Number(command[2]), web: Number(command[4]) } : null,
  };
}

/** Recursive file list, mirroring the walk `doc-counts.test.ts` uses. */
function listFiles(dir) {
  const found = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) found.push(...listFiles(full));
    else if (entry.isFile()) found.push(full);
  }
  return found;
}

/** Test files on disk: `.test.ts` under src/server/test, `.test.ts(x)` under src/web/src. */
export function fileCounts(repoRoot = root) {
  const serverFiles = listFiles(path.join(repoRoot, 'src/server/test')).filter((file) =>
    file.endsWith('.test.ts'),
  ).length;
  const webFiles = listFiles(path.join(repoRoot, 'src/web/src')).filter((file) =>
    /\.test\.tsx?$/.test(file),
  ).length;
  return { serverFiles, webFiles };
}

/**
 * Problems visible without running Vitest: missing fields, docs disagreeing, a total
 * that does not add up, file counts that are not on disk, and a stale npm test comment.
 */
export function consistencyProblems(docs, disk) {
  const problems = [];
  for (const doc of docs) {
    if (doc.missing.length > 0) {
      problems.push(`${doc.file} is missing: ${doc.missing.join(', ')}`);
    }
  }

  const base = docs[0];
  if (base !== undefined && base.missing.length === 0) {
    if (base.command === null) problems.push(`${base.file} is missing: npm test comment`);
    for (const doc of docs.slice(1)) {
      if (doc.missing.length > 0) continue;
      for (const field of Object.keys(FIELDS)) {
        if (doc.counts[field] !== base.counts[field]) {
          problems.push(
            `${doc.file} says ${field}=${doc.counts[field]}, ` +
              `${base.file} says ${base.counts[field]}`,
          );
        }
      }
    }
    if (
      base.command !== null &&
      (base.command.server !== base.counts.server || base.command.web !== base.counts.web)
    ) {
      problems.push(
        `${base.file} npm test comment says ${base.command.server} server + ` +
          `${base.command.web} web; totals say ${base.counts.server} + ${base.counts.web}`,
      );
    }
  }

  for (const doc of docs) {
    if (doc.missing.length > 0) continue;
    if (doc.counts.total !== doc.counts.server + doc.counts.web) {
      problems.push(
        `${doc.file} total ${doc.counts.total} != ${doc.counts.server} + ${doc.counts.web}`,
      );
    }
    if (doc.counts.serverFiles !== disk.serverFiles) {
      problems.push(
        `${doc.file} says ${doc.counts.serverFiles} server files; disk has ${disk.serverFiles}`,
      );
    }
    if (doc.counts.webFiles !== disk.webFiles) {
      problems.push(
        `${doc.file} says ${doc.counts.webFiles} web files; disk has ${disk.webFiles}`,
      );
    }
  }
  return problems;
}

/** Problems between the quoted numbers and a real suite run. */
export function measuredProblems(docs, measured) {
  const problems = [];
  for (const doc of docs) {
    if (doc.missing.length > 0) {
      problems.push(`${doc.file} is missing: ${doc.missing.join(', ')}`);
      continue;
    }
    for (const [field, label] of Object.entries(FIELDS)) {
      if (doc.counts[field] !== measured[field]) {
        problems.push(
          `${doc.file}: ${label} documented ${doc.counts[field]}, measured ${measured[field]}`,
        );
      }
    }
  }

  const base = docs[0];
  if (base !== undefined && base.missing.length === 0) {
    if (base.command === null) {
      problems.push(`${base.file} is missing: npm test comment`);
    } else if (
      base.command.server !== measured.server ||
      base.command.web !== measured.web
    ) {
      problems.push(
        `${base.file}: npm test comment documented ${base.command.server} server + ` +
          `${base.command.web} web, measured ${measured.server} + ${measured.web}`,
      );
    }
  }
  return problems;
}

/** Replace the whole first match of `re` in `text` with `build(match)`. */
function replaceMatch(text, re, build) {
  const match = re.exec(text);
  if (match === null) return text;
  return text.slice(0, match.index) + build(match) + text.slice(match.index + match[0].length);
}

/**
 * Rewrite one doc's five numbers and npm test comment from `counts`, preserving the
 * prose and spacing around them. Patterns the doc does not contain are left alone.
 */
export function applyCounts(doc, counts) {
  let text = doc.text;
  text = replaceMatch(text, TOTAL, (match) => `${counts.total}${match[2]}`);
  text = replaceMatch(
    text,
    SERVER,
    (match) => `${counts.server}${match[2]}${counts.serverFiles}${match[4]}`,
  );
  text = replaceMatch(
    text,
    WEB,
    (match) => `${counts.web}${match[2]}${counts.webFiles}${match[4]}`,
  );
  text = replaceMatch(
    text,
    COMMAND,
    (match) => `${match[1]}${counts.server}${match[3]}${counts.web}${match[5]}`,
  );
  return text;
}

/**
 * Make every doc that quotes all five numbers internally consistent before a run.
 * AGENTS.md supplies the canonical server/web case counts, their sum is the total,
 * and disk supplies the file counts. The npm test comment is rewritten with the same
 * values. Prepared docs are reparsed so their counts and comment match the new text.
 * Returns the prepared docs and only the ones whose text actually changed.
 */
export function bootstrapDocs(docs, disk) {
  const base = docs[0];
  if (base === undefined || base.missing.length > 0) return { docs, changed: [] };
  const counts = {
    total: base.counts.server + base.counts.web,
    server: base.counts.server,
    serverFiles: disk.serverFiles,
    web: base.counts.web,
    webFiles: disk.webFiles,
  };
  const next = docs.map((doc) => {
    if (doc.missing.length > 0) return doc;
    const text = applyCounts(doc, counts);
    return text === doc.text ? doc : parseDoc(doc.file, text);
  });
  const changed = next.filter((doc, index) => doc.text !== docs[index].text);
  return { docs: next, changed };
}

/** Missing quoted numbers that would make `--update` unsafe to start. */
export function validateDocs(docs) {
  const problems = [];
  for (const doc of docs) {
    if (doc.missing.length > 0) {
      problems.push(`${doc.file} is missing: ${doc.missing.join(', ')}`);
    }
  }
  const base = docs[0];
  if (base !== undefined && base.command === null) {
    problems.push(`${base.file} is missing: npm test comment`);
  }
  return problems;
}

function readDocs(repoRoot = root) {
  return DOCS.map((file) =>
    parseDoc(file, readFileSync(path.join(repoRoot, file), 'utf8')),
  );
}

function npmCommand() {
  return process.platform === 'win32' ? 'npm.cmd' : 'npm';
}

function runSuite(suite, tempDir, repoRoot = root) {
  const resultsPath = path.join(tempDir, `${suite.label}-results.json`);
  const result = spawnSync(
    npmCommand(),
    [
      'test',
      '--workspace',
      suite.workspace,
      '--',
      '--reporter=default',
      '--reporter=json',
      `--outputFile.json=${resultsPath}`,
    ],
    { cwd: repoRoot, stdio: 'inherit' },
  );
  if (result.error) throw new Error(`${suite.label}: could not start npm (${result.error.message})`);
  if (result.status !== 0) {
    throw new Error(`${suite.label}: suite exited ${result.status ?? result.signal}`);
  }
  return readResults(resultsPath).total;
}

function measure(repoRoot = root) {
  const tempDir = mkdtempSync(path.join(os.tmpdir(), 'aps-test-counts-'));
  try {
    const server = runSuite(SUITES.server, tempDir, repoRoot);
    const web = runSuite(SUITES.web, tempDir, repoRoot);
    const disk = fileCounts(repoRoot);
    return {
      total: server + web,
      server,
      serverFiles: disk.serverFiles,
      web,
      webFiles: disk.webFiles,
    };
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
}

function summarize(measured) {
  return (
    `${measured.total} vitest cases (${measured.server} server across ${measured.serverFiles} ` +
    `files, ${measured.web} web across ${measured.webFiles} files)`
  );
}

function reportUpdateProblems(problems, stderr) {
  for (const problem of problems) {
    stderr(`check-test-counts: cannot update: ${problem}`);
  }
  stderr('check-test-counts: add the missing quoted line by hand, then re-run --update');
  return 2;
}

function update(
  docs,
  measured,
  {
    repoRoot = root,
    stdout = console.log,
    stderr = console.error,
    writeFile = writeFileSync,
  } = {},
) {
  const problems = validateDocs(docs);
  if (problems.length > 0) return reportUpdateProblems(problems, stderr);

  let changed = 0;
  for (const doc of docs) {
    const next = applyCounts(doc, measured);
    if (next === doc.text) continue;
    writeFile(path.join(repoRoot, doc.file), next);
    changed += 1;
    stdout(`check-test-counts: updated ${doc.file}`);
  }
  stdout(
    changed === 0
      ? `check-test-counts: docs already current at ${summarize(measured)}`
      : `check-test-counts: updated ${changed} doc(s) to ${summarize(measured)}`,
  );
  return 0;
}

function report(problems, stderr = console.error) {
  if (problems.length === 0) return 0;
  for (const problem of problems) stderr(`check-test-counts: ${problem}`);
  return 1;
}

export function main(
  argv = process.argv.slice(2),
  {
    repoRoot = root,
    measure: measureSuites = measure,
    stdout = console.log,
    stderr = console.error,
    writeFile = writeFileSync,
  } = {},
) {
  let docsOnly = false;
  let updateDocs = false;
  for (const arg of argv) {
    if (arg === '--docs-only') docsOnly = true;
    else if (arg === '--update') updateDocs = true;
    else if (arg === '--help' || arg === '-h') {
      stdout(USAGE);
      return 0;
    } else {
      stderr(`check-test-counts: unknown option: ${arg}`);
      stderr(USAGE);
      return 2;
    }
  }
  if (docsOnly && updateDocs) {
    stderr('check-test-counts: --docs-only and --update are mutually exclusive');
    stderr(USAGE);
    return 2;
  }

  let docs;
  let disk;
  try {
    docs = readDocs(repoRoot);
    disk = fileCounts(repoRoot);
  } catch (error) {
    stderr(`check-test-counts: ${error instanceof Error ? error.message : String(error)}`);
    return 2;
  }

  if (docsOnly) {
    const problems = consistencyProblems(docs, disk);
    const code = report(problems, stderr);
    if (problems.length === 0) {
      stdout(
        `check-test-counts: docs agree at ${docs[0].counts.total} vitest cases ` +
          `(${disk.serverFiles} server files, ${disk.webFiles} web files)`,
      );
    }
    return code;
  }

  if (updateDocs) {
    const problems = validateDocs(docs);
    if (problems.length > 0) return reportUpdateProblems(problems, stderr);

    const prepared = bootstrapDocs(docs, disk);
    const remaining = consistencyProblems(prepared.docs, disk);
    if (remaining.length > 0) {
      for (const problem of remaining) {
        stderr(`check-test-counts: cannot update: ${problem}`);
      }
      return 2;
    }
    for (const doc of prepared.changed) {
      writeFile(path.join(repoRoot, doc.file), doc.text);
    }
    if (prepared.changed.length > 0) {
      stdout(
        `check-test-counts: normalized doc counts in ` +
          `${prepared.changed.map((doc) => doc.file).join(', ')}`,
      );
    }

    let measured;
    try {
      measured = measureSuites(repoRoot);
    } catch (error) {
      stderr(`check-test-counts: ${error instanceof Error ? error.message : String(error)}`);
      return 2;
    }

    return update(prepared.docs, measured, { repoRoot, stdout, stderr, writeFile });
  }

  let measured;
  try {
    measured = measureSuites(repoRoot);
  } catch (error) {
    stderr(`check-test-counts: ${error instanceof Error ? error.message : String(error)}`);
    return 2;
  }

  const problems = measuredProblems(docs, measured);
  const code = report(problems, stderr);
  if (problems.length === 0) {
    stdout(`check-test-counts: docs match a real run at ${summarize(measured)}`);
  }
  return code;
}

if (
  process.argv[1] !== undefined &&
  import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href
) {
  process.exitCode = main(process.argv.slice(2));
}
