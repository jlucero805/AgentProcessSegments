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
// (`screen`, `within(...)`, render results, ...). Direct named imports from
// `vitest` may alias `it`, `test`, the hooks, and `vi`.
//
// Case budgets come from the third argument or the `{ timeout }` options object;
// hook budgets come from the second argument; absent budgets use the Vitest
// defaults above. Budgets may be numeric literals, numeric arithmetic, and
// same-file or relative-imported TS/TSX numeric constants (named imports and
// re-exports, including aliases and unambiguous `export *`). A present timeout
// that cannot be resolved is skipped, not guessed.
//
// Direct calls to same-file named or const-bound helpers are followed, including
// same-file helper-to-helper calls, so their waits are compared with every
// calling case/hook. A helper with no caller is skipped.
//
// Limits: cross-file helper calls, callback/property helper dispatch, dynamic or
// non-arithmetic budgets, package/tsconfig-alias imports, default/namespace
// imports, and framework aliases other than direct named imports from `vitest`
// are not followed. A nested function defined inside a case is inside that
// case's range and is attributed to it.
//
// Usage:
//   node scripts/check-web-wait-budgets.mjs [--root <dir>] [--help]
//
// Exit codes: 0 clean, 1 violations, 2 usage or I/O error.
import { readFileSync, readdirSync, realpathSync, statSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import ts from 'typescript';

const repoRoot = path.resolve(fileURLToPath(new URL('../', import.meta.url)));

const USAGE = `Usage: node scripts/check-web-wait-budgets.mjs [--root <dir>] [--help]

Scans src/web/src/**/*.test.{ts,tsx} for waitFor/findBy*/waitForUi budgets that
are not strictly below the enclosing Vitest case or hook timeout (5 s/10 s
defaults; waitForUi defaults to 3 s). Follows direct same-file helper calls and
resolves numeric literals, + - * /, and same-file or relative-imported named
constants (including direct named import aliases from vitest).

Unsupported and unresolved present timeouts are skipped: cross-file helpers,
callback/property helper calls, dynamic budgets, package/path-alias imports,
default/namespace imports, and other framework aliases.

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

function hasModifier(node, kind) {
  return node.modifiers?.some((modifier) => modifier.kind === kind) ?? false;
}

/** Unwrap the wrappers that do not change a numeric expression's value. */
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

/**
 * Evaluate a literal, unary/binary arithmetic, or identifier through `lookup`.
 * Unsupported or non-finite expressions return undefined.
 */
function evaluateNumeric(node, lookup) {
  if (node === undefined) return undefined;
  const valueNode = unwrapNumeric(node);

  if (ts.isNumericLiteral(valueNode)) {
    const value = Number(valueNode.text.replaceAll('_', ''));
    return Number.isFinite(value) ? value : undefined;
  }
  if (ts.isIdentifier(valueNode)) return lookup(valueNode.text);
  if (
    ts.isPrefixUnaryExpression(valueNode) &&
    (valueNode.operator === ts.SyntaxKind.PlusToken ||
      valueNode.operator === ts.SyntaxKind.MinusToken)
  ) {
    const operand = evaluateNumeric(valueNode.operand, lookup);
    if (operand === undefined) return undefined;
    const value = valueNode.operator === ts.SyntaxKind.MinusToken ? -operand : operand;
    return Number.isFinite(value) ? value : undefined;
  }
  if (ts.isBinaryExpression(valueNode)) {
    const left = evaluateNumeric(valueNode.left, lookup);
    const right = evaluateNumeric(valueNode.right, lookup);
    if (left === undefined || right === undefined) return undefined;
    let value;
    switch (valueNode.operatorToken.kind) {
      case ts.SyntaxKind.PlusToken:
        value = left + right;
        break;
      case ts.SyntaxKind.MinusToken:
        value = left - right;
        break;
      case ts.SyntaxKind.AsteriskToken:
        value = left * right;
        break;
      case ts.SyntaxKind.SlashToken:
        value = left / right;
        break;
      default:
        return undefined;
    }
    return Number.isFinite(value) ? value : undefined;
  }
  return undefined;
}

function parseSource(file, source) {
  return ts.createSourceFile(
    file,
    source,
    ts.ScriptTarget.Latest,
    true,
    file.endsWith('.tsx') ? ts.ScriptKind.TSX : ts.ScriptKind.TS,
  );
}

/** Collect every identifier bound by a binding pattern. */
function bindingPatternNames(name, names) {
  if (ts.isIdentifier(name)) {
    names.push(name.text);
    return;
  }
  if (ts.isObjectBindingPattern(name) || ts.isArrayBindingPattern(name)) {
    for (const element of name.elements) {
      if (ts.isBindingElement(element)) bindingPatternNames(element.name, names);
    }
  }
}

function uniqueBinding(map, name, binding) {
  if (map.has(name)) map.set(name, { kind: 'other' });
  else map.set(name, binding);
}

function addExport(info, name, binding) {
  const existing = info.exports.get(name);
  if (existing === undefined) info.exports.set(name, [binding]);
  else existing.push(binding);
}

/** Numeric constants, imports, and export bindings for one parsed module. */
function buildModuleInfo(filePath, sourceFile) {
  const info = {
    filePath,
    sourceFile,
    locals: new Map(),
    exports: new Map(),
    starExports: [],
  };

  for (const statement of sourceFile.statements) {
    if (ts.isImportDeclaration(statement)) {
      const clause = statement.importClause;
      if (
        clause === undefined ||
        !ts.isStringLiteralLike(statement.moduleSpecifier) ||
        clause.isTypeOnly
      ) {
        continue;
      }
      if (clause.name !== undefined) {
        uniqueBinding(info.locals, clause.name.text, { kind: 'other' });
      }
      if (clause.namedBindings === undefined) continue;
      if (ts.isNamespaceImport(clause.namedBindings)) {
        uniqueBinding(info.locals, clause.namedBindings.name.text, { kind: 'other' });
        continue;
      }
      if (!ts.isNamedImports(clause.namedBindings)) continue;
      for (const specifier of clause.namedBindings.elements) {
        if (specifier.isTypeOnly) continue;
        const localName = specifier.name.text;
        const importedName = (specifier.propertyName ?? specifier.name).text;
        uniqueBinding(info.locals, localName, {
          kind: 'import',
          specifier: statement.moduleSpecifier.text,
          imported: importedName,
        });
      }
      continue;
    }

    if (ts.isVariableStatement(statement)) {
      const isConst = (statement.declarationList.flags & ts.NodeFlags.Const) !== 0;
      const exported =
        hasModifier(statement, ts.SyntaxKind.ExportKeyword) &&
        !hasModifier(statement, ts.SyntaxKind.DefaultKeyword);
      for (const declaration of statement.declarationList.declarations) {
        const names = [];
        bindingPatternNames(declaration.name, names);
        for (const name of names) {
          if (
            ts.isIdentifier(declaration.name) &&
            isConst &&
            declaration.initializer !== undefined
          ) {
            uniqueBinding(info.locals, name, {
              kind: 'const',
              initializer: declaration.initializer,
            });
          } else {
            uniqueBinding(info.locals, name, { kind: 'other' });
          }
          if (exported) addExport(info, name, { kind: 'local', localName: name });
        }
      }
      continue;
    }

    if (ts.isFunctionDeclaration(statement) || ts.isClassDeclaration(statement)) {
      if (statement.name === undefined) continue;
      const name = statement.name.text;
      uniqueBinding(info.locals, name, { kind: 'other' });
      if (
        hasModifier(statement, ts.SyntaxKind.ExportKeyword) &&
        !hasModifier(statement, ts.SyntaxKind.DefaultKeyword)
      ) {
        addExport(info, name, { kind: 'other' });
      }
      continue;
    }

    if (ts.isExportDeclaration(statement)) {
      if (statement.isTypeOnly) continue;
      const specifier =
        statement.moduleSpecifier !== undefined &&
        ts.isStringLiteralLike(statement.moduleSpecifier)
          ? statement.moduleSpecifier.text
          : null;
      if (statement.exportClause === undefined) {
        if (specifier !== null) info.starExports.push(specifier);
        continue;
      }
      if (!ts.isNamedExports(statement.exportClause)) continue;
      for (const element of statement.exportClause.elements) {
        if (element.isTypeOnly) continue;
        const exportedName = element.name.text;
        if (exportedName === 'default') continue;
        const importedName = (element.propertyName ?? element.name).text;
        if (specifier !== null) {
          addExport(info, exportedName, {
            kind: 'reexport',
            specifier,
            imported: importedName,
          });
        } else {
          addExport(info, exportedName, { kind: 'local', localName: importedName });
        }
      }
    }
  }

  return info;
}

/** Direct named imports from `vitest`, including aliases of framework names. */
function collectVitestAliases(sourceFile) {
  const aliases = {
    tests: new Set(TEST_NAMES),
    hooks: new Set(HOOK_NAMES),
    vi: new Set(['vi']),
  };
  for (const statement of sourceFile.statements) {
    if (
      !ts.isImportDeclaration(statement) ||
      !ts.isStringLiteralLike(statement.moduleSpecifier) ||
      statement.moduleSpecifier.text !== 'vitest'
    ) {
      continue;
    }
    const clause = statement.importClause;
    if (
      clause === undefined ||
      clause.isTypeOnly ||
      clause.namedBindings === undefined ||
      !ts.isNamedImports(clause.namedBindings)
    ) {
      continue;
    }
    for (const specifier of clause.namedBindings.elements) {
      if (specifier.isTypeOnly) continue;
      const importedName = (specifier.propertyName ?? specifier.name).text;
      const localName = specifier.name.text;
      if (TEST_NAMES.has(importedName)) aliases.tests.add(localName);
      else if (HOOK_NAMES.has(importedName)) aliases.hooks.add(localName);
      else if (importedName === 'vi') aliases.vi.add(localName);
    }
  }
  return aliases;
}

function isWithin(parent, child) {
  const relative = path.relative(parent, child);
  return (
    relative === '' ||
    (relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative))
  );
}

/** Resolve relative TS/TSX modules confined to `root`, caching parsed files. */
function createModuleLoader(root) {
  const rootAbsolute = path.resolve(root);
  let rootReal = rootAbsolute;
  try {
    rootReal = realpathSync(rootAbsolute);
  } catch {
    // The scan itself reports a missing root; keep this fallback for containment checks.
  }
  const cache = new Map();

  function loadFile(file) {
    if (cache.has(file)) return cache.get(file);
    let source;
    try {
      source = readFileSync(file, 'utf8');
    } catch {
      return null;
    }
    const info = buildModuleInfo(file, parseSource(file, source));
    cache.set(file, info);
    return info;
  }

  function resolve(from, specifier) {
    if (
      from.filePath === null ||
      !(specifier.startsWith('./') || specifier.startsWith('../'))
    ) {
      return null;
    }
    const base = path.resolve(path.dirname(from.filePath), specifier);
    const candidates = /\.(?:ts|tsx)$/.test(specifier)
      ? [base]
      : [
          `${base}.ts`,
          `${base}.tsx`,
          path.join(base, 'index.ts'),
          path.join(base, 'index.tsx'),
        ];
    for (const candidate of candidates) {
      let real;
      try {
        real = realpathSync(candidate);
      } catch {
        continue;
      }
      if (!isWithin(rootReal, real)) continue;
      try {
        if (!statSync(real).isFile()) continue;
      } catch {
        continue;
      }
      const info = loadFile(real);
      if (info !== null) return info;
    }
    return null;
  }

  return { resolve };
}

/** Lazy modular evaluator for imports, re-exports, and arithmetic constants. */
function createModuleEvaluator(resolveModule) {
  const exportCache = new Map();
  const exportActive = new Map();
  const localCache = new Map();
  const localActive = new Map();

  function mapFor(cache, info) {
    let map = cache.get(info);
    if (map === undefined) {
      map = new Map();
      cache.set(info, map);
    }
    return map;
  }

  function setFor(cache, info) {
    let set = cache.get(info);
    if (set === undefined) {
      set = new Set();
      cache.set(info, set);
    }
    return set;
  }

  function findExport(info, name) {
    const cache = mapFor(exportCache, info);
    if (cache.has(name)) return cache.get(name);
    const active = setFor(exportActive, info);
    if (active.has(name)) return { found: true, value: undefined };

    active.add(name);
    let result;
    try {
      const descriptors = info.exports.get(name);
      if (descriptors !== undefined) {
        let value;
        if (descriptors.length === 1) {
          const descriptor = descriptors[0];
          if (descriptor.kind === 'local') {
            value = resolveLocal(info, descriptor.localName);
          } else if (descriptor.kind === 'reexport') {
            const target = resolveModule?.(info, descriptor.specifier);
            if (target !== null && target !== undefined) {
              const resolved = findExport(target, descriptor.imported);
              if (resolved.found) value = resolved.value;
            }
          }
        }
        result = { found: true, value };
      } else {
        const found = [];
        for (const specifier of info.starExports) {
          const target = resolveModule?.(info, specifier);
          if (target === null || target === undefined) continue;
          const resolved = findExport(target, name);
          if (resolved.found) found.push(resolved);
        }
        if (found.length === 0) result = { found: false };
        else if (found.length === 1) result = { found: true, value: found[0].value };
        else result = { found: true, value: undefined };
      }
    } finally {
      active.delete(name);
    }
    cache.set(name, result);
    return result;
  }

  function resolveLocal(info, name) {
    const cache = mapFor(localCache, info);
    if (cache.has(name)) return cache.get(name);
    const binding = info.locals.get(name);
    if (binding === undefined) {
      cache.set(name, undefined);
      return undefined;
    }
    const active = setFor(localActive, info);
    if (active.has(name)) return undefined;

    active.add(name);
    let value;
    try {
      if (binding.kind === 'const') {
        value = evaluateNumeric(binding.initializer, (identifier) =>
          resolveLocal(info, identifier),
        );
      } else if (binding.kind === 'import') {
        const target = resolveModule?.(info, binding.specifier);
        if (target !== null && target !== undefined) {
          const resolved = findExport(target, binding.imported);
          if (resolved.found) value = resolved.value;
        }
      }
    } finally {
      active.delete(name);
    }
    cache.set(name, value);
    return value;
  }

  return {
    evaluate(info, node, isShadowed = () => false) {
      return evaluateNumeric(node, (name) =>
        isShadowed(name) ? undefined : resolveLocal(info, name),
      );
    },
  };
}

/** A direct `timeout` property in an object literal, if present. */
function timeoutFromObject(object, evaluate) {
  for (const property of object.properties) {
    if (ts.isPropertyAssignment(property)) {
      if (declaredName(property.name) !== 'timeout') continue;
      return { present: true, value: evaluate(property.initializer) };
    }
    if (ts.isShorthandPropertyAssignment(property) && property.name.text === 'timeout') {
      return { present: true, value: evaluate(property.name) };
    }
  }
  return { present: false, value: undefined };
}

function caseName(argument) {
  return argument !== undefined && ts.isStringLiteralLike(argument)
    ? argument.text
    : '<case>';
}

function caseTimeout(args, evaluate) {
  const options = args[1];
  if (options !== undefined && ts.isObjectLiteralExpression(options)) {
    const result = timeoutFromObject(options, evaluate);
    if (result.present) return result.value ?? null;
    return DEFAULT_CASE_TIMEOUT_MS;
  }
  if (args.length >= 3) return evaluate(args[2]) ?? null;
  return DEFAULT_CASE_TIMEOUT_MS;
}

function hookTimeout(args, evaluate) {
  if (args.length >= 2) return evaluate(args[1]) ?? null;
  return DEFAULT_HOOK_TIMEOUT_MS;
}

function waitCall(node, viNames) {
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
    return ts.isIdentifier(receiver) && viNames.has(receiver.text) ? 'vi.waitFor' : null;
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
function waitBudget(call, name, evaluate) {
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
    const result = timeoutFromObject(argument, evaluate);
    if (!result.present) continue;
    present = true;
    if (result.value !== undefined) return result.value;
  }
  return present ? null : undefined;
}

function addScopeBinding(scope, name, binding) {
  if (scope.bindings.has(name)) {
    scope.bindings.set(name, { kind: 'other' });
    return;
  }
  scope.bindings.set(name, binding);
}

function addPatternScopeBindings(scope, name) {
  const names = [];
  bindingPatternNames(name, names);
  for (const identifier of names) addScopeBinding(scope, identifier, { kind: 'other' });
}

function populateScope(scope, statements, includeImports) {
  for (const statement of statements) {
    if (includeImports && ts.isImportDeclaration(statement)) {
      const clause = statement.importClause;
      if (clause === undefined) continue;
      if (clause.name !== undefined) {
        addScopeBinding(scope, clause.name.text, { kind: 'other' });
      }
      if (clause.namedBindings === undefined) continue;
      if (ts.isNamespaceImport(clause.namedBindings)) {
        addScopeBinding(scope, clause.namedBindings.name.text, { kind: 'other' });
      } else if (ts.isNamedImports(clause.namedBindings)) {
        for (const specifier of clause.namedBindings.elements) {
          addScopeBinding(scope, specifier.name.text, { kind: 'other' });
        }
      }
      continue;
    }
    if (ts.isFunctionDeclaration(statement) && statement.name !== undefined) {
      addScopeBinding(
        scope,
        statement.name.text,
        statement.body === undefined ? { kind: 'other' } : { kind: 'helper', node: statement },
      );
      continue;
    }
    if (ts.isVariableStatement(statement)) {
      const isConst = (statement.declarationList.flags & ts.NodeFlags.Const) !== 0;
      for (const declaration of statement.declarationList.declarations) {
        if (!ts.isIdentifier(declaration.name)) {
          addPatternScopeBindings(scope, declaration.name);
          continue;
        }
        const initializer = declaration.initializer;
        const helper =
          isConst &&
          initializer !== undefined &&
          (ts.isArrowFunction(initializer) || ts.isFunctionExpression(initializer));
        addScopeBinding(
          scope,
          declaration.name.text,
          helper ? { kind: 'helper', node: initializer } : { kind: 'other' },
        );
      }
      continue;
    }
    if (ts.isClassDeclaration(statement) && statement.name !== undefined) {
      addScopeBinding(scope, statement.name.text, { kind: 'other' });
    }
  }
}

/** Lexical scopes for resolving direct same-file helper calls. */
function buildScopeTree(sourceFile) {
  const nodeScopes = new WeakMap();
  const moduleScope = { parent: null, bindings: new Map() };
  populateScope(moduleScope, sourceFile.statements, true);

  function visit(node, scope) {
    if (nodeScopes.has(node)) {
      const mapped = nodeScopes.get(node);
      ts.forEachChild(node, (child) => visit(child, mapped));
      return;
    }
    if (ts.isFunctionLike(node)) {
      const functionScope = { parent: scope, bindings: new Map() };
      nodeScopes.set(node, functionScope);
      for (const parameter of node.parameters ?? []) {
        addPatternScopeBindings(functionScope, parameter.name);
      }
      if (node.body !== undefined && ts.isBlock(node.body)) {
        nodeScopes.set(node.body, functionScope);
        populateScope(functionScope, node.body.statements, false);
      }
      ts.forEachChild(node, (child) => visit(child, functionScope));
      return;
    }
    if (ts.isBlock(node)) {
      const blockScope = { parent: scope, bindings: new Map() };
      nodeScopes.set(node, blockScope);
      populateScope(blockScope, node.statements, false);
      ts.forEachChild(node, (child) => visit(child, blockScope));
      return;
    }
    if (ts.isCatchClause(node)) {
      const catchScope = { parent: scope, bindings: new Map() };
      nodeScopes.set(node, catchScope);
      if (node.variableDeclaration !== undefined) {
        addPatternScopeBindings(catchScope, node.variableDeclaration.name);
      }
      ts.forEachChild(node, (child) => visit(child, catchScope));
      return;
    }
    if (
      (ts.isForStatement(node) || ts.isForInStatement(node) || ts.isForOfStatement(node)) &&
      ts.isVariableDeclarationList(node.initializer)
    ) {
      const forScope = { parent: scope, bindings: new Map() };
      nodeScopes.set(node, forScope);
      const names = [];
      for (const declaration of node.initializer.declarations) {
        bindingPatternNames(declaration.name, names);
      }
      for (const name of names) addScopeBinding(forScope, name, { kind: 'other' });
      ts.forEachChild(node, (child) => visit(child, forScope));
      return;
    }
    ts.forEachChild(node, (child) => visit(child, scope));
  }

  ts.forEachChild(sourceFile, (child) => visit(child, moduleScope));
  return { moduleScope, nodeScopes };
}

function resolveScopeBinding(scope, name) {
  let current = scope;
  while (current !== null) {
    if (current.bindings.has(name)) return current.bindings.get(name);
    current = current.parent;
  }
  return null;
}

/** A local binding shadows a module constant or import with the same name. */
function isLocallyShadowed(scope, moduleScope, name) {
  let current = scope;
  while (current !== null && current !== moduleScope) {
    if (current.bindings.has(name)) return true;
    current = current.parent;
  }
  return false;
}

function scopeAtNode(node, nodeScopes, moduleScope) {
  let current = node;
  while (current !== undefined) {
    const scope = nodeScopes.get(current);
    if (scope !== undefined) return scope;
    current = current.parent;
  }
  return moduleScope;
}

function testContainer(node, aliases, evaluate) {
  if (!ts.isCallExpression(node)) return null;
  if (!aliases.tests.has(rootName(node.expression) ?? '')) return null;
  const callback = callbackArgument(node.arguments);
  if (callback === undefined) return null;
  return {
    name: caseName(node.arguments[0]),
    callNode: node,
    callback,
    timeout: caseTimeout(node.arguments, evaluate),
  };
}

function hookContainer(node, aliases, evaluate) {
  if (!ts.isCallExpression(node)) return null;
  if (!ts.isIdentifier(node.expression) || !aliases.hooks.has(node.expression.text)) return null;
  const callback = callbackArgument(node.arguments);
  if (callback === undefined) return null;
  return {
    name: node.expression.text,
    callNode: node,
    callback,
    timeout: hookTimeout(node.arguments, evaluate),
  };
}

function findContainers(sourceFile, aliases, scopeAtCall, evaluateAt) {
  const containers = [];
  function visit(node) {
    if (ts.isCallExpression(node)) {
      const scope = scopeAtCall(node);
      const evaluate = (expression) => evaluateAt(expression, scope);
      const test = testContainer(node, aliases, evaluate);
      if (test !== null) {
        containers.push(test);
      } else {
        const hook = hookContainer(node, aliases, evaluate);
        if (hook !== null) containers.push(hook);
      }
    }
    ts.forEachChild(node, visit);
  }
  visit(sourceFile);
  return containers;
}

/** Collect waits lexically in a container and through its same-file helpers. */
function collectContainerWaits(container, context) {
  const { aliases, nodeScopes, moduleScope, containerNodes, sourceFile, evaluateAt } = context;
  const waits = new Map();
  const activeHelpers = new Set();

  function addWait(node, call, scope) {
    if (waits.has(node)) return;
    const start = node.getStart(sourceFile);
    const resolved = waitBudget(node, call, (expression) => evaluateAt(expression, scope));
    waits.set(node, {
      line: sourceFile.getLineAndCharacterOfPosition(start).line + 1,
      budget: resolved === null ? null : resolved ?? defaultWaitTimeout(call),
    });
  }

  function walk(node, scope) {
    if (node !== container.callNode && containerNodes.has(node)) return;
    const currentScope = nodeScopes.get(node) ?? scope;
    const call = waitCall(node, aliases.vi);
    if (call !== null) addWait(node, call, currentScope);

    if (ts.isCallExpression(node) && ts.isIdentifier(node.expression)) {
      const binding = resolveScopeBinding(scope, node.expression.text);
      if (binding?.kind === 'helper' && !activeHelpers.has(binding.node)) {
        const helperScope = nodeScopes.get(binding.node) ?? scope;
        activeHelpers.add(binding.node);
        walk(binding.node, helperScope);
        activeHelpers.delete(binding.node);
      }
    }

    ts.forEachChild(node, (child) => walk(child, currentScope));
  }

  const callbackScope = nodeScopes.get(container.callback) ?? moduleScope;
  walk(container.callback, callbackScope);
  return waits.values();
}

function scanModule(info, displayFile, evaluator) {
  const { sourceFile } = info;
  const { moduleScope, nodeScopes } = buildScopeTree(sourceFile);
  const evaluateAt = (node, scope) =>
    evaluator.evaluate(info, node, (name) => isLocallyShadowed(scope, moduleScope, name));
  const aliases = collectVitestAliases(sourceFile);
  const scopeAtCall = (node) => scopeAtNode(node, nodeScopes, moduleScope);
  const containers = findContainers(sourceFile, aliases, scopeAtCall, evaluateAt);
  const containerNodes = new Set(containers.map((container) => container.callNode));
  const context = {
    aliases,
    nodeScopes,
    moduleScope,
    containerNodes,
    sourceFile,
    evaluateAt,
  };

  const violations = [];
  for (const container of containers) {
    for (const wait of collectContainerWaits(container, context)) {
      if (container.timeout === null || wait.budget === null) continue;
      if (wait.budget < container.timeout) continue;
      violations.push({
        file: displayFile,
        line: wait.line,
        name: container.name,
        waitTimeout: wait.budget,
        timeout: container.timeout,
      });
    }
  }

  return violations.sort((left, right) => left.line - right.line);
}

/**
 * Scan one source string. Exported for the node:test fixtures; `file` is only
 * used in the returned violation records and for root-relative imports.
 */
export function scanSource(file, source, options = {}) {
  const sourceFile = parseSource(file, source);
  if (options.root === undefined) {
    const info = buildModuleInfo(null, sourceFile);
    const evaluator = createModuleEvaluator(null);
    return scanModule(info, file, evaluator);
  }
  const root = path.resolve(options.root);
  const loader = createModuleLoader(root);
  const info = buildModuleInfo(path.resolve(root, file), sourceFile);
  const evaluator = createModuleEvaluator(loader.resolve);
  return scanModule(info, file, evaluator);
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
  const rootAbsolute = path.resolve(root);
  const directory = path.join(rootAbsolute, 'src', 'web', 'src');
  const files = listTestFiles(directory).sort();
  const loader = createModuleLoader(rootAbsolute);
  const evaluator = createModuleEvaluator(loader.resolve);
  const violations = [];
  for (const file of files) {
    const relative = path.relative(rootAbsolute, file).split(path.sep).join('/');
    const source = readFileSync(file, 'utf8');
    const info = buildModuleInfo(file, parseSource(relative, source));
    violations.push(...scanModule(info, relative, evaluator));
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
