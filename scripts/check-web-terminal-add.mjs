#!/usr/bin/env node
// Reject TerminalPanel toolbar `+` clicks that can land while the button is disabled.
//
// `src/web/src/TerminalPanel.tsx` renders the toolbar `+` while the initial
// ensure is still pending (`disabled={loading || creating}`), and `newTerminal()`
// returns early while `loading` is true. A test that resolves the button with
// `findByRole`/`getByRole` and clicks immediately can therefore drop the click;
// the race is invisible in isolation and only fails under full-suite CPU load,
// where it reads as an unrelated flake. `src/web/src/TerminalPanel.test.tsx`
// provides
//
//   async function newTerminalButton(): Promise<HTMLElement>
//
// which waits through `waitForUi` until the button is enabled. Every toolbar-`+`
// click must either go through that helper, follow a wait in the same case that
// proves `Loading terminals…` is gone (or the WebSocket is connected), or carry
// an explicit marker:
//
//   // aps-allow-new-terminal-race: <reason>
//
// Put the marker on the click's line, or on a comment-only line immediately
// above it. The reason is required and the marker neither exempts a second click
// nor a different line. The current use covers the intentional disabled-button
// case, where the click must land while the button is disabled to prove that it
// cannot create a second shell.
//
// The scanner parses only `src/web/src/TerminalPanel.test.tsx` with TypeScript's
// per-file `createSourceFile` API (no Program or typecheck), so comments,
// strings, template literals, regex literals, and JSX text cannot produce false
// matches. Lookups are resolved through inline role queries, `within(...)`
// wrappers, destructured role helpers such as `const { findByRole } = screen`,
// and `const`/`let` bindings in the same `it`/`test` case, including array
// results resolved through indexing, `.at()`, or array destructuring. Clicks on
// targets it cannot resolve (collection transforms, property aliases, or
// module-level bindings) are ignored, and waits written outside the case
// (helper functions, hooks) are not readiness evidence.
//
// Usage:
//   node scripts/check-web-terminal-add.mjs [--root <dir>] [--help]
//
// Exit codes: 0 clean, 1 violations, 2 usage or I/O error.
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import ts from 'typescript';

const repoRoot = path.resolve(fileURLToPath(new URL('../', import.meta.url)));

/** The only file this guard reads; the rule is intentionally that narrow. */
const TARGET = 'src/web/src/TerminalPanel.test.tsx';

const USAGE = `Usage: node scripts/check-web-terminal-add.mjs [--root <dir>] [--help]

Scans ${TARGET} for clicks on the TerminalPanel toolbar + that can land while
the button is disabled. Click through newTerminalButton(), wait for
"Loading terminals…" to clear in the same case, or exempt one click with
// aps-allow-new-terminal-race: <reason> on its line or the line above it.

Exit codes: 0 = clean; 1 = violations; 2 = usage or I/O error.`;

const TEST_NAMES = new Set(['it', 'test']);
const ROLE_LOOKUPS = new Set([
  'getByRole',
  'findByRole',
  'queryByRole',
  'getAllByRole',
  'findAllByRole',
  'queryAllByRole',
]);
const ARRAY_ROLE_LOOKUPS = new Set(['getAllByRole', 'findAllByRole', 'queryAllByRole']);
const CLICK_RECEIVERS = new Set(['fireEvent', 'userEvent']);
const READY_HELPER = 'newTerminalButton';
const LOADING_CLEARED = /Loading terminals[\s\S]*?not\.toBeInTheDocument/;
const SOCKET_EVIDENCE = /FakeWebSocket/;
const TOOLBAR_PREFIX = 'New terminal:';
const ALLOW_MARKER = /\/\/\s*aps-allow-new-terminal-race:\s*\S/;
const ALLOW_MARKER_LINE = /^\s*\/\/\s*aps-allow-new-terminal-race:\s*\S/;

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

/** A property key written as an identifier, string, or private name. */
function propertyKeyText(name) {
  return ts.isIdentifier(name) || ts.isStringLiteralLike(name) ? name.text : null;
}

/** Strip `await`, parentheses, assertions, and `!` so a target reads directly. */
function unwrap(expression) {
  let current = expression;
  for (;;) {
    if (
      ts.isAwaitExpression(current) ||
      ts.isParenthesizedExpression(current) ||
      ts.isAsExpression(current) ||
      ts.isTypeAssertionExpression(current) ||
      ts.isNonNullExpression(current) ||
      (typeof ts.isSatisfiesExpression === 'function' && ts.isSatisfiesExpression(current))
    ) {
      current = current.expression;
      continue;
    }
    return current;
  }
}

function isTestCall(node) {
  return ts.isCallExpression(node) && TEST_NAMES.has(rootName(node.expression) ?? '');
}

function isReadinessCall(node) {
  if (!ts.isCallExpression(node)) return false;
  if (ts.isIdentifier(node.expression)) return node.expression.text === 'waitForUi';
  if (propertyName(node.expression) !== 'waitFor') return false;
  const receiver = ts.isPropertyAccessExpression(node.expression) ? node.expression.expression : null;
  return ts.isIdentifier(receiver) && receiver.text === 'vi';
}

function isReadyHelperCall(expression) {
  const value = unwrap(expression);
  return (
    ts.isCallExpression(value) &&
    ts.isIdentifier(value.expression) &&
    value.expression.text === READY_HELPER
  );
}

/** The `name` option of a role query, when it is a plain literal. */
function roleNameOption(call) {
  const options = call.arguments[1];
  if (options === undefined || !ts.isObjectLiteralExpression(options)) return null;
  for (const property of options.properties) {
    if (!ts.isPropertyAssignment(property)) continue;
    if (propertyKeyText(property.name) !== 'name') continue;
    return unwrap(property.initializer);
  }
  return null;
}

/** Whether a role query targets the toolbar `+` accessible name. */
function hasToolbarRoleName(call) {
  const option = roleNameOption(call);
  if (option === null) return false;
  if (ts.isRegularExpressionLiteral(option)) {
    // `RegularExpressionLiteral.text` keeps its slashes; tolerate both shapes
    // so the check does not depend on that detail.
    return option.text.replace(/^\//, '').startsWith(`^${TOOLBAR_PREFIX}`);
  }
  if (ts.isStringLiteralLike(option)) {
    return option.text.startsWith(TOOLBAR_PREFIX);
  }
  return false;
}

function lookupKind(method) {
  return ARRAY_ROLE_LOOKUPS.has(method) ? 'array' : 'raw';
}

/** Whether an expression is the `screen` object or a `within(...)` wrapper. */
function isLookupProvider(expression) {
  const value = unwrap(expression);
  if (ts.isIdentifier(value)) return value.text === 'screen';
  if (!ts.isCallExpression(value)) return false;
  if (ts.isIdentifier(value.expression)) return value.expression.text === 'within';
  return propertyName(value.expression) === 'within';
}

/** The array expression indexed by `x[0]` or `x.at(0)`, or null. */
function elementSource(expression) {
  const value = unwrap(expression);
  if (ts.isElementAccessExpression(value)) {
    const index = unwrap(value.argumentExpression);
    return ts.isNumericLiteral(index) ? value.expression : null;
  }
  if (
    ts.isCallExpression(value) &&
    ts.isPropertyAccessExpression(value.expression) &&
    value.expression.name.text === 'at'
  ) {
    return value.expression.expression;
  }
  return null;
}

/** The click target expression of `fireEvent.click(x)`, `x.click()`, or null. */
function clickTarget(node) {
  if (!ts.isCallExpression(node)) return null;
  if (propertyName(node.expression) !== 'click') return null;
  const receiver = ts.isPropertyAccessExpression(node.expression)
    ? node.expression.expression
    : ts.isElementAccessExpression(node.expression)
      ? node.expression.expression
      : null;
  if (receiver === null) return null;
  if (ts.isIdentifier(receiver) && CLICK_RECEIVERS.has(receiver.text)) {
    return node.arguments[0] ?? null;
  }
  return receiver;
}

function isAllowed(source, lineIndex) {
  const lines = source.split(/\r?\n/);
  const line = lines[lineIndex] ?? '';
  if (ALLOW_MARKER.test(line)) return true;
  const previous = lines[lineIndex - 1] ?? '';
  return ALLOW_MARKER_LINE.test(previous);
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
    ts.ScriptKind.TSX,
  );

  const tests = [];
  const waits = [];
  const declarations = [];
  const clicks = [];
  const helperDeclarations = [];

  function visit(node) {
    if (isTestCall(node)) {
      tests.push({ start: node.getStart(sourceFile), end: node.getEnd() });
    }

    if (
      (ts.isFunctionDeclaration(node) && node.name?.text === READY_HELPER) ||
      (ts.isVariableDeclaration(node) &&
        ts.isIdentifier(node.name) &&
        node.name.text === READY_HELPER)
    ) {
      helperDeclarations.push(node);
    }

    if (isReadinessCall(node)) {
      const body = source.slice(node.getStart(sourceFile), node.getEnd());
      waits.push({
        position: node.getStart(sourceFile),
        settled: LOADING_CLEARED.test(body) || SOCKET_EVIDENCE.test(body),
      });
    }

    if (ts.isVariableDeclaration(node) && node.initializer) {
      declarations.push({ node, position: node.getStart(sourceFile) });
    }

    const target = clickTarget(node);
    if (target !== null) {
      clicks.push({ position: node.getStart(sourceFile), target });
    }

    ts.forEachChild(node, visit);
  }

  visit(sourceFile);

  const innermostTest = (position) => {
    let best = null;
    for (const range of tests) {
      if (position < range.start || position >= range.end) continue;
      if (best === null || range.end - range.start < best.end - best.start) best = range;
    }
    return best === null ? null : best.start;
  };
  for (const wait of waits) wait.caseStart = innermostTest(wait.position);
  for (const declaration of declarations) {
    declaration.caseStart = innermostTest(declaration.position);
  }

  const helperAliases = [];
  const bindings = [];

  for (const { node, position, caseStart } of declarations) {
    if (ts.isObjectBindingPattern(node.name) && isLookupProvider(node.initializer)) {
      for (const element of node.name.elements) {
        if (!ts.isBindingElement(element) || !ts.isIdentifier(element.name)) continue;
        const key =
          element.propertyName === undefined
            ? element.name.text
            : propertyKeyText(element.propertyName);
        if (key === null || !ROLE_LOOKUPS.has(key)) continue;
        helperAliases.push({
          name: element.name.text,
          lookup: key,
          position,
          caseStart,
        });
      }
      continue;
    }

    if (ts.isIdentifier(node.name)) {
      bindings.push({
        name: node.name.text,
        position,
        caseStart,
        initializer: node.initializer,
        elementOfArray: false,
      });
    } else if (ts.isArrayBindingPattern(node.name)) {
      for (const element of node.name.elements) {
        if (!ts.isBindingElement(element)) continue;
        if (element.dotDotDotToken !== undefined) continue;
        if (!ts.isIdentifier(element.name)) continue;
        bindings.push({
          name: element.name.text,
          position,
          caseStart,
          initializer: node.initializer,
          elementOfArray: true,
        });
      }
    }
  }

  const helperAliasFor = (name, caseStart, position) => {
    let best = null;
    for (const candidate of helperAliases) {
      if (candidate.name !== name) continue;
      if (candidate.caseStart !== caseStart) continue;
      if (candidate.position >= position) continue;
      if (best === null || candidate.position > best.position) best = candidate;
    }
    return best;
  };

  const bindingCache = new Map();
  const resolvingBindings = new Set();

  function resolveBindingTarget(binding) {
    if (bindingCache.has(binding)) return bindingCache.get(binding);
    if (resolvingBindings.has(binding)) return null;
    resolvingBindings.add(binding);
    const initializerTarget = resolveExpression(binding.initializer, binding.caseStart);
    let target = null;
    if (binding.elementOfArray) {
      if (initializerTarget !== null && initializerTarget.kind === 'array') {
        target = { kind: 'raw', lookup: initializerTarget.lookup };
      }
    } else {
      target = initializerTarget;
    }
    resolvingBindings.delete(binding);
    bindingCache.set(binding, target);
    return target;
  }

  function resolveBinding(name, caseStart, position) {
    let best = null;
    for (const candidate of bindings) {
      if (candidate.name !== name) continue;
      if (candidate.caseStart !== caseStart) continue;
      if (candidate.position >= position) continue;
      if (best === null || candidate.position > best.position) best = candidate;
    }
    return best === null ? null : resolveBindingTarget(best);
  }

  function resolveExpression(expression, caseStart) {
    const value = unwrap(expression);
    if (isReadyHelperCall(value)) return { kind: 'ready', lookup: null };
    if (ts.isCallExpression(value)) {
      const directMethod = propertyName(value.expression);
      if (directMethod !== null && ROLE_LOOKUPS.has(directMethod)) {
        if (!hasToolbarRoleName(value)) return null;
        return { kind: lookupKind(directMethod), lookup: directMethod };
      }
      if (ts.isIdentifier(value.expression)) {
        const alias = helperAliasFor(
          value.expression.text,
          caseStart,
          value.expression.getStart(sourceFile),
        );
        if (alias !== null) {
          if (!hasToolbarRoleName(value)) return null;
          return { kind: lookupKind(alias.lookup), lookup: alias.lookup };
        }
      }
    }
    const arraySource = elementSource(value);
    if (arraySource !== null) {
      const sourceTarget = resolveExpression(arraySource, caseStart);
      if (sourceTarget !== null && sourceTarget.kind === 'array') {
        return { kind: 'raw', lookup: sourceTarget.lookup };
      }
      return null;
    }
    if (ts.isIdentifier(value)) {
      return resolveBinding(value.text, caseStart, value.getStart(sourceFile));
    }
    return null;
  }

  const lineOf = (position) =>
    sourceFile.getLineAndCharacterOfPosition(position).line + 1;

  const violations = [];

  for (const click of clicks) {
    const caseStart = innermostTest(click.position);
    const target = resolveExpression(click.target, caseStart);
    if (target === null || target.kind !== 'raw') continue;

    const settled = waits.some(
      (wait) =>
        wait.settled && wait.caseStart === caseStart && wait.position < click.position,
    );
    if (settled) continue;

    const line = lineOf(click.position);
    if (isAllowed(source, line - 1)) continue;

    violations.push({
      file,
      line,
      message:
        `toolbar + clicked through ${target.lookup}() before the button is enabled; ` +
        `use ${READY_HELPER}() or wait for "Loading terminals…" to clear, or add ` +
        '// aps-allow-new-terminal-race: <reason>',
    });
  }

  if (helperDeclarations.length === 0) {
    violations.push({
      file,
      line: 1,
      message:
        `${READY_HELPER}() is missing; the guard resolves toolbar + clicks through it`,
    });
  } else {
    const body = helperDeclarations
      .map((node) => source.slice(node.getStart(sourceFile), node.getEnd()))
      .join('\n');
    if (!body.includes(TOOLBAR_PREFIX) || !body.includes('toBeEnabled')) {
      violations.push({
        file,
        line: lineOf(helperDeclarations[0].getStart(sourceFile)),
        message:
          `${READY_HELPER}() must combine a "${TOOLBAR_PREFIX}" role lookup with ` +
          'toBeEnabled(); do not weaken the readiness helper',
      });
    }
  }

  return violations.sort((left, right) => left.line - right.line);
}

/** Scan the one guarded file under `root`, returning violations sorted by line. */
export function scanRepo(root = repoRoot) {
  return scanSource(TARGET, readFileSync(path.join(root, TARGET), 'utf8'));
}

export function formatViolation(violation) {
  return `${violation.file}:${violation.line}: ${violation.message}`;
}

export function main(argv) {
  let options;
  try {
    options = parseArgs(argv);
  } catch (error) {
    if (error instanceof UsageError) {
      console.error(`check-web-terminal-add: ${error.message}`);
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
    console.error(`check-web-terminal-add: ${error.message}`);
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
