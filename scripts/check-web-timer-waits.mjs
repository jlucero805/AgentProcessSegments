#!/usr/bin/env node
// Reject Testing Library waits that cannot retry under Vitest fake timers.
//
// `@testing-library/dom` only recognizes Jest's fake timers. Under Vitest,
// `waitFor` schedules its retry with whatever `setInterval`/`setTimeout` is
// installed, so a test that fakes either timer can hang until the case timeout;
// `findBy*` delegates to the same `waitFor`. Fake-timer cases must wait through
// `waitForUi` from `src/web/src/test/waitFor.ts` (backed by
// `vi.waitFor`) or use an explicit, per-call allowlist comment:
//
//   // aps-allow-real-timer-wait: <reason>
//
// Put the comment on the wait's line, or on a comment-only line immediately
// above it for a multi-line call. The reason is required and the marker only
// exempts that call. The current tree is expected to be clean, so a new marker
// should be rare and should explain why the faked clock cannot affect the wait.
//
// The scanner parses each test file with TypeScript's per-file `createSourceFile`
// API (no Program or typecheck) and walks call expressions. That keeps comments,
// strings, template literals, regex literals, and JSX text from producing false
// matches. Installs inside `it`/`test` cases are tracked in source order;
// installs in a hook, describe body, or top-level code apply conservatively to
// tests in that scope. It does not follow helper calls or aliased `vi` objects.
//
// Usage:
//   node scripts/check-web-timer-waits.mjs [--root <dir>] [--help]
//
// Exit codes: 0 clean, 1 violations, 2 usage or I/O error.
import { readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import ts from 'typescript';

const repoRoot = path.resolve(fileURLToPath(new URL('../', import.meta.url)));

const USAGE = `Usage: node scripts/check-web-timer-waits.mjs [--root <dir>] [--help]

Scans src/web/src/**/*.test.{ts,tsx} for Testing Library waitFor/findBy* calls
made while Vitest fake timers are installed. Wait through waitForUi from
src/web/src/test/waitFor.ts instead, or exempt one call with
// aps-allow-real-timer-wait: <reason> on its line or the line above it.

Exit codes: 0 = clean; 1 = violations; 2 = usage or I/O error.`;

const TEST_NAMES = new Set(['it', 'test']);
const ALLOW_MARKER = /\/\/\s*aps-allow-real-timer-wait:\s*\S/;
const ALLOW_MARKER_LINE = /^\s*\/\/\s*aps-allow-real-timer-wait:\s*\S/;

export class UsageError extends Error {}

function failUsage(message) {
  throw new UsageError(message);
}

export function parseArgs(argv) {
  const options = { root: repoRoot, help: false };

  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === '--root') {
      const value = argv[index + 1];
      index += 1;
      if (value === undefined || value === '') failUsage('--root needs a directory');
      options.root = value;
    } else if (arg.startsWith('--root=')) {
      const value = arg.slice('--root='.length);
      if (value === '') failUsage('--root needs a directory');
      options.root = value;
    } else if (arg === '--help' || arg === '-h') {
      options.help = true;
    } else if (arg.startsWith('-')) {
      failUsage(`unknown option: ${arg}`);
    } else {
      failUsage(`unexpected argument: ${arg}`);
    }
  }

  return options;
}

/** The leftmost identifier of a possibly chained expression (`it.each` -> `it`). */
function rootName(expression) {
  let current = expression;
  while (
    ts.isPropertyAccessExpression(current) ||
    ts.isElementAccessExpression(current) ||
    ts.isCallExpression(current)
  ) {
    current = current.expression;
  }
  return ts.isIdentifier(current) ? current.text : null;
}

function isTestCall(node) {
  return ts.isCallExpression(node) && TEST_NAMES.has(rootName(node.expression) ?? '');
}

function isDescribeCall(node) {
  return ts.isCallExpression(node) && rootName(node.expression) === 'describe';
}

function propertyName(expression) {
  if (ts.isPropertyAccessExpression(expression)) return expression.name.text;
  if (
    ts.isElementAccessExpression(expression) &&
    ts.isStringLiteralLike(expression.argumentExpression)
  ) {
    return expression.argumentExpression.text;
  }
  return null;
}

function isViReceiver(expression) {
  return ts.isIdentifier(expression) && expression.text === 'vi';
}

/** `install`, `restore`, or null for a `vi.useFakeTimers`/`useRealTimers` call. */
function timerCall(node) {
  if (!ts.isCallExpression(node)) return null;
  const name = propertyName(node.expression);
  if (name === null) return null;
  const receiver = ts.isPropertyAccessExpression(node.expression) ||
    ts.isElementAccessExpression(node.expression)
    ? node.expression.expression
    : null;
  if (!isViReceiver(receiver)) return null;
  if (name === 'useFakeTimers') return 'install';
  if (name === 'useRealTimers') return 'restore';
  return null;
}

function waitingCall(node) {
  if (!ts.isCallExpression(node)) return null;
  const callee = node.expression;

  if (ts.isIdentifier(callee)) {
    if (callee.text === 'waitFor' || /^find(?:All)?By[A-Z]/.test(callee.text)) return callee.text;
    return null;
  }

  const name = propertyName(callee);
  if (name === null) return null;
  if (name === 'waitFor') {
    const receiver =
      ts.isPropertyAccessExpression(callee) || ts.isElementAccessExpression(callee)
        ? callee.expression
        : null;
    if (isViReceiver(receiver)) return null;
    return name;
  }
  return /^find(?:All)?By[A-Z]/.test(name) ? name : null;
}

/** The position to report: the callee name if possible, else the call start. */
function reportPosition(node, sourceFile) {
  const callee = node.expression;
  if (ts.isPropertyAccessExpression(callee)) return callee.name.getStart(sourceFile);
  return callee.getStart(sourceFile);
}

function isAllowed(source, lineIndex) {
  const lines = source.split(/\r?\n/);
  const line = lines[lineIndex] ?? '';
  if (ALLOW_MARKER.test(line)) return true;
  const previous = lines[lineIndex - 1] ?? '';
  return ALLOW_MARKER_LINE.test(previous);
}

function innermost(range, position) {
  let best = null;
  for (const candidate of range) {
    if (position < candidate.start || position >= candidate.end) continue;
    if (best === null || candidate.end - candidate.start < best.end - best.start) {
      best = candidate;
    }
  }
  return best;
}

/**
 * Scan one source string. Exported for the node:test fixtures; `file` is only
 * used in the returned violation records.
 */
export function scanSource(file, source) {
  const sourceFile = ts.createSourceFile(
    file,
    source,
    ts.ScriptTarget.Latest,
    true,
    file.endsWith('.tsx') ? ts.ScriptKind.TSX : ts.ScriptKind.TS,
  );

  const tests = [];
  const describes = [];
  const installs = [];
  const restores = [];
  const waits = [];

  function visit(node) {
    if (isTestCall(node)) {
      tests.push({ start: node.getStart(sourceFile), end: node.getEnd() });
    } else if (isDescribeCall(node)) {
      describes.push({ start: node.getStart(sourceFile), end: node.getEnd() });
    }

    const timer = timerCall(node);
    if (timer !== null) {
      const event = { start: node.getStart(sourceFile), kind: timer };
      if (timer === 'install') installs.push(event);
      else restores.push(event);
    }

    const wait = waitingCall(node);
    if (wait !== null) {
      waits.push({
        start: node.getStart(sourceFile),
        position: reportPosition(node, sourceFile),
        call: wait,
      });
    }

    ts.forEachChild(node, visit);
  }

  visit(sourceFile);

  const topTests = tests.filter(
    (test) =>
      !tests.some(
        (other) => other !== test && other.start < test.start && other.end >= test.end,
      ),
  );
  const violationFor = (event) => {
    const line = sourceFile.getLineAndCharacterOfPosition(event.position).line + 1;
    if (isAllowed(source, line - 1)) return null;
    return { file, line, call: event.call };
  };
  const violations = [];

  if (topTests.length === 0) {
    const events = [
      ...installs.map((event) => ({ ...event, kind: 'install' })),
      ...restores.map((event) => ({ ...event, kind: 'restore' })),
      ...waits.map((event) => ({ ...event, kind: 'wait' })),
    ].sort((left, right) => left.start - right.start);
    let fake = false;
    for (const event of events) {
      if (event.kind === 'install') fake = true;
      else if (event.kind === 'restore') fake = false;
      else if (fake) {
        const violation = violationFor(event);
        if (violation !== null) violations.push(violation);
      }
    }
    return violations;
  }

  const ambient = [
    ...installs.map((event) => ({ ...event, kind: 'install' })),
    ...restores.map((event) => ({ ...event, kind: 'restore' })),
  ]
    .filter(
      (event) =>
        !tests.some((test) => event.start >= test.start && event.start < test.end),
    )
    .sort((left, right) => left.start - right.start);

  for (const test of topTests) {
    let fake = false;
    for (const event of ambient) {
      if (event.start >= test.start) break;
      const describe = innermost(describes, event.start);
      if (describe !== null && (test.start < describe.start || test.end > describe.end)) continue;
      fake = event.kind === 'install';
    }

    const events = [
      ...installs
        .filter((event) => event.start >= test.start && event.start < test.end)
        .map((event) => ({ ...event, kind: 'install' })),
      ...restores
        .filter((event) => event.start >= test.start && event.start < test.end)
        .map((event) => ({ ...event, kind: 'restore' })),
      ...waits
        .filter((event) => event.start >= test.start && event.start < test.end)
        .map((event) => ({ ...event, kind: 'wait' })),
    ].sort((left, right) => left.start - right.start);

    for (const event of events) {
      if (event.kind === 'install') fake = true;
      else if (event.kind === 'restore') fake = false;
      else if (fake) {
        const violation = violationFor(event);
        if (violation !== null) violations.push(violation);
      }
    }
  }

  return violations;
}

function listTestFiles(directory) {
  const files = [];
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    const full = path.join(directory, entry.name);
    if (entry.isDirectory()) files.push(...listTestFiles(full));
    else if (entry.isFile() && /\.test\.tsx?$/.test(entry.name)) files.push(full);
  }
  return files;
}

/** Scan every web test file under `root`, returning violations sorted by file/line. */
export function scanRepo(root = repoRoot) {
  const directory = path.join(root, 'src', 'web', 'src');
  const files = listTestFiles(directory).sort();
  const violations = [];
  for (const file of files) {
    const relative = path.relative(root, file).split(path.sep).join('/');
    violations.push(...scanSource(relative, readFileSync(file, 'utf8')));
  }
  return violations.sort(
    (left, right) => left.file.localeCompare(right.file) || left.line - right.line,
  );
}

export function formatViolation(violation) {
  return (
    `${violation.file}:${violation.line}: Testing Library ${violation.call}() after ` +
    'vi.useFakeTimers(); use waitForUi() from src/web/src/test/waitFor.ts or add ' +
    '// aps-allow-real-timer-wait: <reason>'
  );
}

export function main(argv) {
  let options;
  try {
    options = parseArgs(argv);
  } catch (error) {
    if (error instanceof UsageError) {
      console.error(`check-web-timer-waits: ${error.message}`);
      console.error(USAGE);
      return 2;
    }
    throw error;
  }

  if (options.help) {
    console.log(USAGE);
    return 0;
  }

  let violations;
  try {
    violations = scanRepo(path.resolve(options.root));
  } catch (error) {
    console.error(`check-web-timer-waits: ${error.message}`);
    return 2;
  }

  if (violations.length === 0) return 0;

  for (const violation of violations) console.error(formatViolation(violation));
  return 1;
}

const invoked =
  process.argv[1] !== undefined &&
  import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;
if (invoked) {
  process.exitCode = main(process.argv.slice(2));
}
