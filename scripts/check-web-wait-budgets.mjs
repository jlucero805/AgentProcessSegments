#!/usr/bin/env node
// Reject web-test waits whose budget is not strictly below their case/hook timeout.
//
// Vitest 5 defaults to a 5 s testTimeout and a 10 s hookTimeout. A wait whose
// budget meets or exceeds its enclosing timeout cannot report its assertion: the
// case dies with "Test timed out" first. `src/web/vite.config.ts` leaves both
// defaults unset (D150), and `viteConfig.test.ts` locks that assumption;
// `waitForUi` from `src/web/src/test/waitFor.ts` defaults to 3 s.
//
// The scanner parses each test file with TypeScript's per-file `createSourceFile`
// API (no Program or typecheck) and walks call expressions. It recognizes
// `waitFor`, `findBy*`, `findAllBy*`, `waitForUi`, `waitForElementToBeRemoved`,
// `vi.waitFor`, and property-access `findBy*`/`findAllBy*` on any receiver
// (`screen`, `within(...)`, render results, ...). Case budgets come from the third
// argument or the `{ timeout }` options object; hook budgets come from the second
// argument; absent budgets use the Vitest defaults above. A timeout that is
// present but not a numeric literal or module-scope numeric const is skipped, not
// guessed, so imported, reexported, computed, local, and non-object options
// budgets cannot produce a false pass.
//
// Limits: it does not follow helper calls, imported/reexported/computed budgets,
// or aliased `it`/`test`/`vi`. A wait in a module/describe-level helper is outside
// any case/hook range and is skipped; callers must keep their case budget above
// the helper's internal waits. A nested function defined inside a case is inside
// that case's range and is attributed to it.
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

Scans src/web/src/**/*.test.{ts,tsx} for waitFor/findBy*/waitForUi budgets that
are not strictly below the enclosing Vitest case or hook timeout (5 s/10 s
defaults; waitForUi defaults to 3 s). A timeout that is present but not a numeric
literal or module-scope numeric const is skipped.

Exit codes: 0 = clean; 1 = violations; 2 = usage or I/O error.`;

const TEST_NAMES = new Set(['it', 'test']);
const HOOK_NAMES = new Set(['beforeEach', 'afterEach', 'beforeAll', 'afterAll']);
const DEFAULT_CASE_TIMEOUT_MS = 5_000;
const DEFAULT_HOOK_TIMEOUT_MS = 10_000;
const DEFAULT_WAIT_TIMEOUT_MS = 1_000;
const DEFAULT_UI_WAIT_TIMEOUT_MS = 3_000;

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

/** The member name of a possibly computed property access. */
function memberName(expression) {
  if (ts.isPropertyAccessExpression(expression)) return expression.name.text;
  if (
    ts.isElementAccessExpression(expression) &&
    ts.isStringLiteralLike(expression.argumentExpression)
  ) {
    return expression.argumentExpression.text;
  }
  return null;
}

/** The name of a property declaration (identifier, string, or numeric). */
function declaredName(name) {
  if (ts.isIdentifier(name) || ts.isStringLiteralLike(name) || ts.isNumericLiteral(name)) {
    return name.text;
  }
  return null;
}

function callbackArgument(args) {
  return args.find((argument) => ts.isArrowFunction(argument) || ts.isFunctionExpression(argument));
}

/** Unwrap the wrappers that do not change a numeric literal's value. */
function unwrapNumeric(node) {
  let current = node;
  while (
    ts.isParenthesizedExpression(current) ||
    ts.isAsExpression(current) ||
    ts.isSatisfiesExpression(current) ||
    ts.isNonNullExpression(current)
  ) {
    current = current.expression;
  }
  return current;
}

/** A numeric literal or a module-scope numeric const, or undefined. */
function numericValue(node, consts) {
  if (node === undefined) return undefined;
  const valueNode = unwrapNumeric(node);
  if (ts.isNumericLiteral(valueNode)) {
    const value = Number(valueNode.text.replaceAll('_', ''));
    return Number.isFinite(value) ? value : undefined;
  }
  if (ts.isIdentifier(valueNode)) return consts.get(valueNode.text);
  return undefined;
}

/** Module-scope numeric consts only; imported/reexported/computed values are skipped. */
function collectModuleConsts(sourceFile) {
  const consts = new Map();
  for (const statement of sourceFile.statements) {
    if (!ts.isVariableStatement(statement)) continue;
    if ((statement.declarationList.flags & ts.NodeFlags.Const) === 0) continue;
    for (const declaration of statement.declarationList.declarations) {
      if (!ts.isIdentifier(declaration.name) || declaration.initializer === undefined) continue;
      const value = numericValue(declaration.initializer, new Map());
      if (value !== undefined) consts.set(declaration.name.text, value);
    }
  }
  return consts;
}

/** A direct `timeout` property in an object literal, if present. */
function timeoutFromObject(object, consts) {
  for (const property of object.properties) {
    if (ts.isPropertyAssignment(property)) {
      if (declaredName(property.name) !== 'timeout') continue;
      return { present: true, value: numericValue(property.initializer, consts) };
    }
    if (ts.isShorthandPropertyAssignment(property) && property.name.text === 'timeout') {
      return { present: true, value: numericValue(property.name, consts) };
    }
  }
  return { present: false, value: undefined };
}

function caseName(argument) {
  return argument !== undefined && ts.isStringLiteralLike(argument)
    ? argument.text
    : '<case>';
}

function caseTimeout(args, consts) {
  const options = args[1];
  if (options !== undefined && ts.isObjectLiteralExpression(options)) {
    const result = timeoutFromObject(options, consts);
    if (result.present) return result.value ?? null;
    return DEFAULT_CASE_TIMEOUT_MS;
  }
  if (args.length >= 3) return numericValue(args[2], consts) ?? null;
  return DEFAULT_CASE_TIMEOUT_MS;
}

function hookTimeout(args, consts) {
  if (args.length >= 2) return numericValue(args[1], consts) ?? null;
  return DEFAULT_HOOK_TIMEOUT_MS;
}

function waitCall(node) {
  if (!ts.isCallExpression(node)) return null;
  const callee = node.expression;

  if (ts.isIdentifier(callee)) {
    if (
      callee.text === 'waitFor' ||
      callee.text === 'waitForUi' ||
      callee.text === 'waitForElementToBeRemoved'
    ) {
      return callee.text;
    }
    return /^find(?:All)?By[A-Z]/.test(callee.text) ? callee.text : null;
  }

  const name = memberName(callee);
  if (name === null) return null;
  if (name === 'waitFor') {
    const receiver =
      ts.isPropertyAccessExpression(callee) || ts.isElementAccessExpression(callee)
        ? callee.expression
        : null;
    return ts.isIdentifier(receiver) && receiver.text === 'vi' ? 'vi.waitFor' : null;
  }
  return /^find(?:All)?By[A-Z]/.test(name) ? name : null;
}

function defaultWaitTimeout(call) {
  return call === 'waitForUi' ? DEFAULT_UI_WAIT_TIMEOUT_MS : DEFAULT_WAIT_TIMEOUT_MS;
}

/** Where a framework wait reads its options object, or -1 when it has none. */
function waitOptionsIndex(call) {
  if (
    call === 'waitFor' ||
    call === 'waitForUi' ||
    call === 'waitForElementToBeRemoved' ||
    call === 'vi.waitFor'
  ) {
    return 1;
  }
  if (/^find(?:All)?By[A-Z]/.test(call)) return 2;
  return -1;
}

function isUndefinedIdentifier(node) {
  return ts.isIdentifier(node) && node.text === 'undefined';
}

/**
 * The declared wait budget, null when the framework options or a timeout property
 * is present but unresolvable.
 */
function waitBudget(call, name, consts) {
  const optionsIndex = waitOptionsIndex(name);
  const options = optionsIndex === -1 ? undefined : call.arguments[optionsIndex];
  if (
    options !== undefined &&
    !ts.isObjectLiteralExpression(options) &&
    !isUndefinedIdentifier(options)
  ) {
    return null;
  }

  let present = false;
  for (const argument of call.arguments) {
    if (!ts.isObjectLiteralExpression(argument)) continue;
    const result = timeoutFromObject(argument, consts);
    if (!result.present) continue;
    present = true;
    if (result.value !== undefined) return result.value;
  }
  return present ? null : undefined;
}

function testContainer(node, sourceFile, consts) {
  if (!ts.isCallExpression(node)) return null;
  if (!TEST_NAMES.has(rootName(node.expression) ?? '')) return null;
  if (callbackArgument(node.arguments) === undefined) return null;
  return {
    name: caseName(node.arguments[0]),
    start: node.getStart(sourceFile),
    end: node.getEnd(),
    timeout: caseTimeout(node.arguments, consts),
  };
}

function hookContainer(node, sourceFile, consts) {
  if (!ts.isCallExpression(node)) return null;
  if (!ts.isIdentifier(node.expression) || !HOOK_NAMES.has(node.expression.text)) return null;
  if (callbackArgument(node.arguments) === undefined) return null;
  return {
    name: node.expression.text,
    start: node.getStart(sourceFile),
    end: node.getEnd(),
    timeout: hookTimeout(node.arguments, consts),
  };
}

/** The smallest container whose source range contains `position`. */
function innermostContainer(containers, position) {
  let best = null;
  for (const container of containers) {
    if (position < container.start || position >= container.end) continue;
    if (best === null || container.end - container.start < best.end - best.start) {
      best = container;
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
  const consts = collectModuleConsts(sourceFile);
  const containers = [];
  const waits = [];

  function visit(node) {
    const test = testContainer(node, sourceFile, consts);
    if (test !== null) {
      containers.push(test);
    } else {
      const hook = hookContainer(node, sourceFile, consts);
      if (hook !== null) containers.push(hook);
    }

    const call = waitCall(node);
    if (call !== null) {
      const start = node.getStart(sourceFile);
      const resolved = waitBudget(node, call, consts);
      waits.push({
        start,
        line: sourceFile.getLineAndCharacterOfPosition(start).line + 1,
        budget: resolved === null ? null : resolved ?? defaultWaitTimeout(call),
      });
    }

    ts.forEachChild(node, visit);
  }

  visit(sourceFile);

  const violations = [];
  for (const wait of waits) {
    const container = innermostContainer(containers, wait.start);
    if (container === null || container.timeout === null || wait.budget === null) continue;
    if (wait.budget < container.timeout) continue;
    violations.push({
      file,
      line: wait.line,
      name: container.name,
      waitTimeout: wait.budget,
      timeout: container.timeout,
    });
  }

  return violations.sort((left, right) => left.line - right.line);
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
    `${violation.file}:${violation.line}: ${JSON.stringify(violation.name)}: ` +
    `wait timeout ${violation.waitTimeout} ms is not below the case timeout ` +
    `${violation.timeout} ms`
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
