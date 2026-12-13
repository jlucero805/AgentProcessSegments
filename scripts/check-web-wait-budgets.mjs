#!/usr/bin/env node
// Reject web-test waits whose budget cannot finish before the case/hook timeout.
//
// Vitest defaults to a 5 s case timeout and a 10 s hook timeout. A wait that is
// allowed to run for at least that long can never report its own assertion: the
// case dies with "Test timed out" first. Every recognized wait inside an
// `it`/`test` case or a `beforeEach`/`afterEach`/`beforeAll`/`afterAll` hook must
// therefore have a budget strictly below the enclosing container timeout.
//
// Recognized waits are Testing Library `waitFor`, `findBy*`, `findAllBy*`, and
// `waitForElementToBeRemoved`; `vi.waitFor`; and the repo's `waitForUi` helper.
// A wait budget comes from a `timeout` property in an inline object-literal
// argument, a numeric literal, or a module-scope numeric const. Without one, the
// framework defaults apply: 1000 ms for Testing Library and `vi.waitFor`, 3000 ms
// for `waitForUi`. Case budgets come from the third argument or the
// `{ timeout }` options object; hook budgets from the second argument.
//
// The scanner parses each test file with TypeScript's per-file
// `createSourceFile` API (no Program or typecheck) and walks call expressions,
// so comments, strings, template literals, regexes, and JSX text cannot produce
// false matches. It does not follow helper functions, imported/re-exported or
// computed budgets, non-object-literal options variables, or aliased
// `it`/`test`/`vi` bindings; those forms are skipped rather than guessed.
//
// Usage:
//   node scripts/check-web-wait-budgets.mjs [--root <dir>] [--help]
//
// Exit codes: 0 clean, 1 violations, 2 usage or I/O error.
import { readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import ts from 'typescript';

const repoRoot = path.resolve(fileURLToPath(new URL('../', import.meta.url)));

const USAGE = `Usage: node scripts/check-web-wait-budgets.mjs [--root <dir>] [--help]

Scans src/web/src/**/*.test.{ts,tsx} for async waits whose timeout is not
strictly below the enclosing case or hook timeout. Give the case a larger
third-argument timeout, or lower the wait below Vitest's 5000 ms case and
10000 ms hook defaults.

Exit codes: 0 = clean; 1 = violations; 2 = usage or I/O error.`;

const TEST_NAMES = new Set(['it', 'test']);
const HOOK_NAMES = new Set(['beforeEach', 'afterEach', 'beforeAll', 'afterAll']);
const DEFAULT_CASE_TIMEOUT_MS = 5_000;
const DEFAULT_HOOK_TIMEOUT_MS = 10_000;
const DEFAULT_WAIT_TIMEOUT_MS = 1_000;
const DEFAULT_WAIT_FOR_UI_TIMEOUT_MS = 3_000;
const FIND_BY = /^find(?:All)?By[A-Z]/;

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

function propertyKeyName(name) {
  if (ts.isIdentifier(name) || ts.isStringLiteralLike(name)) return name.text;
  if (ts.isNumericLiteral(name)) return name.text;
  return null;
}

function isViReceiver(expression) {
  return ts.isIdentifier(expression) && expression.text === 'vi';
}

function literalNumericValue(expression) {
  if (ts.isNumericLiteral(expression)) return Number(expression.text.replaceAll('_', ''));
  if (ts.isParenthesizedExpression(expression)) return literalNumericValue(expression.expression);
  return null;
}

/** Numeric literal or module-scope const, or null when the value is not static. */
function resolveBudget(expression, consts) {
  const literal = literalNumericValue(expression);
  if (literal !== null) return literal;
  if (ts.isIdentifier(expression)) return consts.get(expression.text) ?? null;
  return null;
}

function moduleNumericConsts(sourceFile) {
  const consts = new Map();
  for (const statement of sourceFile.statements) {
    if (!ts.isVariableStatement(statement)) continue;
    if ((statement.declarationList.flags & ts.NodeFlags.Const) === 0) continue;
    for (const declaration of statement.declarationList.declarations) {
      if (!ts.isIdentifier(declaration.name) || declaration.initializer === undefined) continue;
      const value = literalNumericValue(declaration.initializer);
      if (value !== null) consts.set(declaration.name.text, value);
    }
  }
  return consts;
}

/** `{ present, value }` for a `timeout` property; value is null when unresolved. */
function timeoutProperty(objectLiteral, consts) {
  for (const property of objectLiteral.properties) {
    if (!ts.isPropertyAssignment(property)) continue;
    if (propertyKeyName(property.name) !== 'timeout') continue;
    return { present: true, value: resolveBudget(property.initializer, consts) };
  }
  return { present: false, value: null };
}

function caseTimeout(call, consts) {
  const options = call.arguments[1];
  if (options !== undefined && ts.isObjectLiteralExpression(options)) {
    const timeout = timeoutProperty(options, consts);
    return timeout.present ? timeout.value : DEFAULT_CASE_TIMEOUT_MS;
  }

  if (call.arguments.length >= 3) {
    const timeout = call.arguments[2];
    return timeout === undefined ? DEFAULT_CASE_TIMEOUT_MS : resolveBudget(timeout, consts);
  }

  return DEFAULT_CASE_TIMEOUT_MS;
}

function hookTimeout(call, consts) {
  if (call.arguments.length < 2) return DEFAULT_HOOK_TIMEOUT_MS;
  const timeout = call.arguments[1];
  return timeout === undefined ? DEFAULT_HOOK_TIMEOUT_MS : resolveBudget(timeout, consts);
}

function containerName(call, sourceFile) {
  const first = call.arguments[0];
  if (first === undefined) return '<anonymous>';
  if (ts.isStringLiteralLike(first)) return first.text;
  return first.getText(sourceFile);
}

/** True for `it(...)`/`test(...)` and the outer `it.each([...])(...)` call. */
function isTestContainer(node) {
  if (!ts.isCallExpression(node)) return false;
  if (!TEST_NAMES.has(rootName(node.expression) ?? '')) return false;
  const first = node.arguments[0];
  return first !== undefined && !ts.isArrayLiteralExpression(first);
}

function isHookContainer(node) {
  return ts.isCallExpression(node) && HOOK_NAMES.has(rootName(node.expression) ?? '');
}

/** The wait name, or null when the call is not a recognized wait. */
function waitName(call) {
  const callee = call.expression;

  if (ts.isIdentifier(callee)) {
    if (
      callee.text === 'waitFor' ||
      callee.text === 'waitForUi' ||
      callee.text === 'waitForElementToBeRemoved' ||
      FIND_BY.test(callee.text)
    ) {
      return callee.text;
    }
    return null;
  }

  const name = propertyName(callee);
  if (name === null) return null;
  if (name === 'waitFor') {
    const receiver =
      ts.isPropertyAccessExpression(callee) || ts.isElementAccessExpression(callee)
        ? callee.expression
        : null;
    return receiver !== null && isViReceiver(receiver) ? 'vi.waitFor' : null;
  }
  return FIND_BY.test(name) ? name : null;
}

/** Where a framework wait reads its options object, or -1 when it has none. */
function waitOptionsIndex(wait) {
  if (wait === 'waitFor' || wait === 'vi.waitFor' || wait === 'waitForUi') return 1;
  if (wait === 'waitForElementToBeRemoved') return 1;
  if (FIND_BY.test(wait)) return 2;
  return -1;
}

function waitTimeout(call, wait, consts) {
  for (const argument of call.arguments) {
    if (!ts.isObjectLiteralExpression(argument)) continue;
    const timeout = timeoutProperty(argument, consts);
    if (timeout.present) return timeout.value;
  }

  const index = waitOptionsIndex(wait);
  const options = index === -1 ? undefined : call.arguments[index];
  if (options !== undefined && !(ts.isIdentifier(options) && options.text === 'undefined')) {
    return null;
  }

  return wait === 'waitForUi' ? DEFAULT_WAIT_FOR_UI_TIMEOUT_MS : DEFAULT_WAIT_TIMEOUT_MS;
}

function innermost(ranges, position) {
  let best = null;
  for (const candidate of ranges) {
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
  const consts = moduleNumericConsts(sourceFile);
  const containers = [];
  const waits = [];

  function visit(node) {
    if (isTestContainer(node)) {
      const budget = caseTimeout(node, consts);
      if (budget !== null) {
        containers.push({
          start: node.getStart(sourceFile),
          end: node.getEnd(),
          name: containerName(node, sourceFile),
          budget,
        });
      }
    } else if (isHookContainer(node)) {
      const budget = hookTimeout(node, consts);
      if (budget !== null) {
        containers.push({
          start: node.getStart(sourceFile),
          end: node.getEnd(),
          name: node.expression.getText(sourceFile),
          budget,
        });
      }
    }

    if (ts.isCallExpression(node)) {
      const name = waitName(node);
      if (name !== null) {
        const budget = waitTimeout(node, name, consts);
        if (budget !== null) {
          waits.push({
            start: node.getStart(sourceFile),
            position: node.getStart(sourceFile),
            name,
            budget,
          });
        }
      }
    }

    ts.forEachChild(node, visit);
  }

  visit(sourceFile);

  const violations = [];
  for (const wait of waits) {
    const container = innermost(containers, wait.start);
    if (container === null) continue;
    if (wait.budget >= container.budget) {
      violations.push({
        file,
        line: sourceFile.getLineAndCharacterOfPosition(wait.position).line + 1,
        name: container.name,
        wait: wait.name,
        budget: wait.budget,
        containerBudget: container.budget,
      });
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
    `${violation.file}:${violation.line}: "${violation.name}": ` +
    `wait timeout ${violation.budget} ms is not below the case timeout ` +
    `${violation.containerBudget} ms`
  );
}

export function main(argv) {
  let options;
  try {
    options = parseArgs(argv);
  } catch (error) {
    if (error instanceof UsageError) {
      console.error(`check-web-wait-budgets: ${error.message}`);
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
    console.error(`check-web-wait-budgets: ${error.message}`);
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
