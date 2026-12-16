import path from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';
import { walkFiles } from '../src/util/files.js';

const repo = path.resolve(fileURLToPath(new URL('../../../', import.meta.url)));
const testDir = path.join(repo, 'src', 'server', 'test');

/** Files whose every test must carry an explicit per-test timeout. */
const INTEGRATION_FILES = new Set([
  'cutover.test.ts',
  'upgrade.test.ts',
  'http.test.ts',
  'dev-preflight.test.ts',
]);

const TEST_ROOTS = new Set(['it', 'test']);
const FACTORY_METHODS = new Set(['skipIf', 'runIf', 'each', 'for']);
const CHILD_PROCESS_MODULES = new Set(['child_process', 'node:child_process']);
const CHILD_PROCESS_APIS = new Set([
  'exec',
  'execSync',
  'execFile',
  'execFileSync',
  'spawn',
  'spawnSync',
  'fork',
]);
const RUN_PROCESS_MODULES = new Set(['./run-process', './run-process.js']);
const UTIL_MODULES = new Set(['node:util', 'util']);

interface SpawnNames {
  /** Identifiers called directly, e.g. `runProcess` or an aliased `git`. */
  direct: Set<string>;
  /** Namespace bindings such as `cp` from `import * as cp from 'node:child_process'`. */
  namespaces: Set<string>;
}

interface Registration {
  node: ts.CallExpression;
  name: string;
  title: string;
  callback: ts.Expression | undefined;
  timeout: ts.Expression | undefined;
}

export interface TimeoutOffender {
  file: string;
  line: number;
  title: string;
  reason: string;
}

/**
 * Static timeout guard for server tests.
 *
 * Spawn detection follows direct `node:child_process`/`node-pty`/`runProcess`/`makeApp`
 * calls, same-file wrappers, relative imports/re-exports under `src/server`, class
 * constructors and methods reached through constructed instances, local helper
 * aliases, and direct `util.promisify(<spawn API>)` bindings. It also follows callback
 * defaults and nullish aliases (`git = runGit`, `input.git ?? runGit`) through local
 * positional or object-property forwarding at each call site, using the default for
 * omitted/undefined values and not attributing it when a known non-spawning callback
 * is supplied. Unresolved callbacks remain conservative when they may select a
 * spawning default. A function that constructs a class with spawn-capable methods is
 * also treated as spawn-capable, so a test using a daemon or store factory is covered.
 * Test registrations resolve same-file aliases such as
 * `const posixIt = it.skipIf(...)`.
 *
 * Resolving higher-order callback flows beyond those local chains (callbacks returned
 * from calls or passed through third-party wrappers, or promisifying through a
 * computed/aliased expression), reflection/dynamic dispatch, computed method names,
 * object-literal methods, third-party module internals, imported/modifier
 * test-registration aliases, and assignments after declaration stay out of static
 * reach; an unresolved callback can still be treated conservatively when a spawning
 * default may apply. The four integration files are covered wholesale regardless of
 * body.
 */
const PTY_MODULES = new Set(['node-pty']);
const PTY_SPAWN_APIS = new Set(['spawn']);
const ALL_SPAWN_APIS = new Set([...CHILD_PROCESS_APIS, ...PTY_SPAWN_APIS]);
const VIRTUAL_ROOT = path.resolve('/virtual-timeout-guard');

const COMPILER_OPTIONS: ts.CompilerOptions = {
  target: ts.ScriptTarget.ES2022,
  module: ts.ModuleKind.NodeNext,
  moduleResolution: ts.ModuleResolutionKind.NodeNext,
  noEmit: true,
  noLib: true,
  skipLibCheck: true,
  types: [],
};

/** Flatten an identifier/property/bracket callee into path parts, or null when dynamic. */
function calleeParts(expression: ts.Expression): string[] | null {
  if (ts.isIdentifier(expression)) return [expression.text];
  if (ts.isPropertyAccessExpression(expression)) {
    const left = calleeParts(expression.expression);
    return left === null ? null : [...left, expression.name.text];
  }
  if (
    ts.isElementAccessExpression(expression) &&
    expression.argumentExpression !== undefined &&
    ts.isStringLiteralLike(expression.argumentExpression)
  ) {
    const left = calleeParts(expression.expression);
    return left === null ? null : [...left, expression.argumentExpression.text];
  }
  return null;
}

/** Local names bound to a process-spawning API, including simple aliases. */
function spawnNames(sourceFile: ts.SourceFile): SpawnNames {
  const direct = new Set(['makeApp']);
  const namespaces = new Set<string>();
  const spawnApis = new Set<string>();
  const promisifyBindings = new Set<string>();
  const promisifyNamespaces = new Set<string>();

  for (const statement of sourceFile.statements) {
    if (!ts.isImportDeclaration(statement)) continue;
    const moduleSpecifier = statement.moduleSpecifier;
    if (!ts.isStringLiteral(moduleSpecifier)) continue;
    const importClause = statement.importClause;
    if (importClause === undefined) continue;
    const bindings = importClause.namedBindings;

    if (UTIL_MODULES.has(moduleSpecifier.text)) {
      if (bindings === undefined) continue;
      if (ts.isNamespaceImport(bindings)) {
        promisifyNamespaces.add(bindings.name.text);
        continue;
      }
      if (!ts.isNamedImports(bindings)) continue;
      for (const element of bindings.elements) {
        if ((element.propertyName ?? element.name).text === 'promisify') {
          promisifyBindings.add(element.name.text);
        }
      }
      continue;
    }

    const childProcess = CHILD_PROCESS_MODULES.has(moduleSpecifier.text);
    const pty = PTY_MODULES.has(moduleSpecifier.text);
    const runProcess = RUN_PROCESS_MODULES.has(moduleSpecifier.text);
    const processModule = childProcess || pty;
    if (!processModule && !runProcess) continue;
    const apis = pty ? PTY_SPAWN_APIS : CHILD_PROCESS_APIS;

    if (processModule && importClause.name !== undefined) {
      namespaces.add(importClause.name.text);
    }

    if (bindings === undefined) continue;
    if (processModule && ts.isNamespaceImport(bindings)) {
      namespaces.add(bindings.name.text);
      continue;
    }
    if (!ts.isNamedImports(bindings)) continue;
    for (const element of bindings.elements) {
      const imported = (element.propertyName ?? element.name).text;
      if (processModule && apis.has(imported)) {
        direct.add(element.name.text);
        spawnApis.add(element.name.text);
      }
      if (runProcess && imported === 'runProcess') {
        direct.add(element.name.text);
      }
    }
  }

  const isPromisify = (expression: ts.Expression): boolean => {
    const parts = calleeParts(expression);
    if (parts === null) return false;
    if (parts.length === 1) return promisifyBindings.has(parts[0] ?? '');
    return (
      parts.length === 2 &&
      promisifyNamespaces.has(parts[0] ?? '') &&
      parts[1] === 'promisify'
    );
  };
  const isPromisifiableSpawnApi = (expression: ts.Expression): boolean => {
    const parts = calleeParts(unwrapExpression(expression));
    if (parts === null) return false;
    if (parts.length === 1) return spawnApis.has(parts[0] ?? '');
    return (
      parts.length === 2 &&
      namespaces.has(parts[0] ?? '') &&
      ALL_SPAWN_APIS.has(parts[1] ?? '')
    );
  };

  for (const statement of sourceFile.statements) {
    if (!ts.isVariableStatement(statement)) continue;
    for (const declaration of statement.declarationList.declarations) {
      if (!ts.isIdentifier(declaration.name) || declaration.initializer === undefined) {
        continue;
      }
      const initializer = unwrapExpression(declaration.initializer);
      if (!ts.isCallExpression(initializer) || !isPromisify(initializer.expression)) {
        continue;
      }
      const wrapped = initializer.arguments[0];
      if (wrapped !== undefined && isPromisifiableSpawnApi(wrapped)) {
        direct.add(declaration.name.text);
      }
    }
  }

  return { direct, namespaces };
}

function isSpawnCall(node: ts.CallExpression, names: SpawnNames): boolean {
  const parts = calleeParts(node.expression);
  if (parts === null) return false;
  if (parts.length === 1) return names.direct.has(parts[0] ?? '');
  if (parts.length === 2) {
    return names.namespaces.has(parts[0] ?? '') && ALL_SPAWN_APIS.has(parts[1] ?? '');
  }
  return false;
}

interface Analysis {
  checker: ts.TypeChecker;
  bodies: Map<ts.Symbol, ts.Node[]>;
  owners: Map<ts.Node, ts.Symbol>;
  spawnNames: Map<ts.SourceFile, SpawnNames>;
  capable: Set<ts.Symbol>;
  /** Class symbols whose own constructor body reaches a spawn. */
  constructorCapable: Set<ts.Symbol>;
  /** Callables that invoke or forward a callback parameter and need call-site analysis. */
  callDependent: Set<ts.Symbol>;
}

interface Callables {
  bodies: Map<ts.Symbol, ts.Node[]>;
  owners: Map<ts.Node, ts.Symbol>;
  classMembers: Map<ts.Symbol, ts.Symbol[]>;
  classes: Set<ts.Symbol>;
}

/** Build a program from virtual sources and/or files on disk, resolving only relative imports. */
function createProgramFor(
  virtualFiles: ReadonlyMap<string, string>,
  roots: readonly string[],
): ts.Program {
  const options = COMPILER_OPTIONS;
  const baseHost = ts.createCompilerHost(options, true);
  const virtual = new Map(
    [...virtualFiles].map(([fileName, source]) => [path.resolve(fileName), source]),
  );
  const virtualPaths = [...virtual.keys()];
  const baseFileExists = baseHost.fileExists.bind(baseHost);
  const baseReadFile = baseHost.readFile.bind(baseHost);
  const baseGetSourceFile = baseHost.getSourceFile.bind(baseHost);
  const baseDirectoryExists = baseHost.directoryExists?.bind(baseHost);

  const host: ts.CompilerHost = {
    ...baseHost,
    fileExists: (fileName) => virtual.has(path.resolve(fileName)) || baseFileExists(fileName),
    readFile: (fileName) => virtual.get(path.resolve(fileName)) ?? baseReadFile(fileName),
    directoryExists: (directoryName) => {
      const resolved = path.resolve(directoryName);
      return (
        resolved === path.parse(resolved).root ||
        virtualPaths.some((fileName) => fileName.startsWith(`${resolved}${path.sep}`)) ||
        (baseDirectoryExists?.(directoryName) ?? false)
      );
    },
    getSourceFile: (fileName, languageVersion, onError, shouldCreateNewSourceFile) => {
      const source = virtual.get(path.resolve(fileName));
      if (source !== undefined) {
        return ts.createSourceFile(fileName, source, languageVersion, true);
      }
      return baseGetSourceFile(fileName, languageVersion, onError, shouldCreateNewSourceFile);
    },
    writeFile: () => {},
    resolveModuleNameLiterals: (literals, containingFile, redirectedReference, compilerOptions) =>
      literals.map((literal) => {
        if (!literal.text.startsWith('.')) return { resolvedModule: undefined };
        return ts.resolveModuleName(
          literal.text,
          containingFile,
          compilerOptions,
          host,
          undefined,
          redirectedReference,
        );
      }),
  };

  return ts.createProgram(roots, options, host);
}

function unwrapExpression(expression: ts.Expression): ts.Expression {
  let current = expression;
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

function symbolAtExpression(
  checker: ts.TypeChecker,
  expression: ts.Expression,
): ts.Symbol | undefined {
  const unwrapped = unwrapExpression(expression);
  if (ts.isPropertyAccessExpression(unwrapped)) {
    return (
      checker.getSymbolAtLocation(unwrapped.name) ?? checker.getSymbolAtLocation(unwrapped)
    );
  }
  return checker.getSymbolAtLocation(unwrapped);
}

/** Resolve import aliases and local variable aliases to the declaration symbol they reach. */
function resolveTargetSymbol(
  checker: ts.TypeChecker,
  bodies: ReadonlyMap<ts.Symbol, ts.Node[]>,
  owners: ReadonlyMap<ts.Node, ts.Symbol>,
  symbol: ts.Symbol,
  seen: Set<ts.Symbol> = new Set(),
): ts.Symbol {
  let current = symbol;
  const aliases = new Set<ts.Symbol>();
  while ((current.flags & ts.SymbolFlags.Alias) !== 0 && !aliases.has(current)) {
    aliases.add(current);
    try {
      const next = checker.getAliasedSymbol(current);
      if (next === current) break;
      current = next;
    } catch {
      break;
    }
  }

  // Property access can return a transient symbol; map its declaration back to the
  // symbol collected from the class/function declaration.
  const declared = current.declarations
    ?.map((declaration) => owners.get(declaration))
    .find((candidate) => candidate !== undefined);
  if (declared !== undefined) current = declared;

  if (seen.has(current)) return current;
  seen.add(current);
  if (bodies.has(current)) return current;

  for (const declaration of current.declarations ?? []) {
    if (
      !ts.isVariableDeclaration(declaration) ||
      !ts.isIdentifier(declaration.name) ||
      declaration.initializer === undefined
    ) {
      continue;
    }
    const initializer = unwrapExpression(declaration.initializer);
    if (
      ts.isArrowFunction(initializer) ||
      ts.isFunctionExpression(initializer) ||
      ts.isClassExpression(initializer)
    ) {
      continue;
    }
    const nextSymbol = symbolAtExpression(checker, initializer);
    if (nextSymbol === undefined) continue;
    const target = resolveTargetSymbol(checker, bodies, owners, nextSymbol, seen);
    if (target !== current) return target;
  }

  return current;
}

function targetForExpression(
  analysis: Analysis,
  expression: ts.Expression,
): ts.Symbol | undefined {
  const symbol = symbolAtExpression(analysis.checker, expression);
  if (symbol === undefined) return undefined;
  return resolveTargetSymbol(analysis.checker, analysis.bodies, analysis.owners, symbol);
}

function collectCallables(program: ts.Program, checker: ts.TypeChecker): Callables {
  const bodies = new Map<ts.Symbol, ts.Node[]>();
  const owners = new Map<ts.Node, ts.Symbol>();
  const classMembers = new Map<ts.Symbol, ts.Symbol[]>();
  const classes = new Set<ts.Symbol>();

  const addBody = (
    symbol: ts.Symbol | undefined,
    body: ts.Node,
    declaration: ts.Node,
  ): void => {
    if (symbol === undefined) return;
    const existing = bodies.get(symbol);
    if (existing === undefined) bodies.set(symbol, [body]);
    else existing.push(body);
    owners.set(declaration, symbol);
  };
  const addMember = (classSymbol: ts.Symbol, member: ts.Symbol): void => {
    const existing = classMembers.get(classSymbol);
    if (existing === undefined) classMembers.set(classSymbol, [member]);
    else existing.push(member);
  };
  const recordClass = (node: ts.ClassLikeDeclaration): void => {
    if (node.name === undefined) return;
    const classSymbol = checker.getSymbolAtLocation(node.name);
    if (classSymbol === undefined) return;
    classes.add(classSymbol);
    owners.set(node, classSymbol);
    for (const member of node.members) {
      if (ts.isConstructorDeclaration(member) && member.body !== undefined) {
        addBody(classSymbol, member, member);
      } else if (
        ts.isMethodDeclaration(member) ||
        ts.isGetAccessorDeclaration(member) ||
        ts.isSetAccessorDeclaration(member)
      ) {
        const symbol = checker.getSymbolAtLocation(member.name);
        if (symbol !== undefined) {
          addBody(symbol, member, member);
          addMember(classSymbol, symbol);
        }
      } else if (
        ts.isPropertyDeclaration(member) &&
        member.initializer !== undefined &&
        (ts.isArrowFunction(member.initializer) || ts.isFunctionExpression(member.initializer))
      ) {
        const symbol = checker.getSymbolAtLocation(member.name);
        if (symbol !== undefined) {
          addBody(symbol, member.initializer, member);
          addMember(classSymbol, symbol);
        }
      }
    }
  };

  const visit = (node: ts.Node): void => {
    if (ts.isFunctionDeclaration(node) && node.name !== undefined && node.body !== undefined) {
      addBody(checker.getSymbolAtLocation(node.name), node, node);
    } else if (
      ts.isVariableDeclaration(node) &&
      ts.isIdentifier(node.name) &&
      node.initializer !== undefined &&
      (ts.isArrowFunction(node.initializer) || ts.isFunctionExpression(node.initializer))
    ) {
      addBody(checker.getSymbolAtLocation(node.name), node.initializer, node);
    } else if (ts.isClassDeclaration(node) || ts.isClassExpression(node)) {
      recordClass(node);
    }
    ts.forEachChild(node, visit);
  };

  for (const sourceFile of program.getSourceFiles()) visit(sourceFile);
  return { bodies, owners, classMembers, classes };
}

/** Whether a node calls a spawn API, constructs a spawning class, or reaches a capable wrapper. */
function nodeReachesSpawnBase(
  node: ts.Node,
  analysis: Analysis,
  constructCapableClasses: boolean,
): boolean {
  let found = false;
  const visit = (child: ts.Node): void => {
    if (found) return;
    if (ts.isCallExpression(child)) {
      const names = analysis.spawnNames.get(child.getSourceFile());
      if (names !== undefined && isSpawnCall(child, names)) {
        found = true;
        return;
      }
      const target = targetForExpression(analysis, child.expression);
      if (target !== undefined && analysis.capable.has(target)) {
        found = true;
        return;
      }
    } else if (ts.isNewExpression(child)) {
      const target = targetForExpression(analysis, child.expression);
      if (
        target !== undefined &&
        (analysis.constructorCapable.has(target) ||
          (constructCapableClasses && analysis.capable.has(target)))
      ) {
        found = true;
        return;
      }
    }
    ts.forEachChild(child, visit);
  };
  visit(node);
  return found;
}

/**
 * Compute spawn-capable functions, methods, and classes to a fixpoint. A class is
 * capable when its constructor reaches a spawn or any of its own methods does, so
 * constructing a store that can later spawn is conservatively attributed too.
 */
function analyzeProgram(program: ts.Program, checker: ts.TypeChecker): Analysis {
  const { bodies, owners, classMembers, classes } = collectCallables(program, checker);
  const spawnNamesByFile = new Map<ts.SourceFile, SpawnNames>();
  for (const sourceFile of program.getSourceFiles()) {
    spawnNamesByFile.set(sourceFile, spawnNames(sourceFile));
  }
  const analysis: Analysis = {
    checker,
    bodies,
    owners,
    spawnNames: spawnNamesByFile,
    capable: new Set(),
    constructorCapable: new Set(),
    callDependent: new Set(),
  };

  let changed = true;
  while (changed) {
    changed = false;
    for (const [symbol, nodes] of bodies) {
      if (analysis.capable.has(symbol)) continue;
      if (nodes.some((body) => nodeReachesSpawnBase(body, analysis, true))) {
        analysis.capable.add(symbol);
        if (classes.has(symbol)) analysis.constructorCapable.add(symbol);
        changed = true;
      }
    }
    for (const [classSymbol, members] of classMembers) {
      if (analysis.capable.has(classSymbol)) continue;
      if (members.some((member) => analysis.capable.has(member))) {
        analysis.capable.add(classSymbol);
        changed = true;
      }
    }
  }

  let dependentChanged = true;
  while (dependentChanged) {
    dependentChanged = false;
    for (const [symbol, nodes] of bodies) {
      if (analysis.callDependent.has(symbol)) continue;
      if (nodes.some((body) => bodyNeedsCallAnalysis(body, analysis))) {
        analysis.callDependent.add(symbol);
        dependentChanged = true;
      }
    }
  }
  return analysis;
}

function bodyContent(node: ts.Node): ts.Node {
  if (
    ts.isFunctionDeclaration(node) ||
    ts.isFunctionExpression(node) ||
    ts.isArrowFunction(node) ||
    ts.isMethodDeclaration(node) ||
    ts.isConstructorDeclaration(node) ||
    ts.isGetAccessorDeclaration(node) ||
    ts.isSetAccessorDeclaration(node)
  ) {
    return node.body ?? node;
  }
  return node;
}

function collectBindingSymbols(
  name: ts.BindingName,
  checker: ts.TypeChecker,
  symbols: Set<ts.Symbol>,
): void {
  if (ts.isIdentifier(name)) {
    const symbol = checker.getSymbolAtLocation(name);
    if (symbol !== undefined) symbols.add(symbol);
    return;
  }
  for (const element of name.elements) {
    if (ts.isBindingElement(element)) {
      collectBindingSymbols(element.name, checker, symbols);
    } else if (ts.isOmittedExpression(element)) {
      continue;
    }
  }
}

function expressionMentionsSymbols(
  expression: ts.Node,
  symbols: ReadonlySet<ts.Symbol>,
  checker: ts.TypeChecker,
): boolean {
  let found = false;
  const visit = (node: ts.Node): void => {
    if (found) return;
    if (ts.isIdentifier(node)) {
      const symbol = checker.getSymbolAtLocation(node);
      if (symbol !== undefined && symbols.has(symbol)) {
        found = true;
        return;
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(expression);
  return found;
}

function isPropertyLikeSymbol(symbol: ts.Symbol | undefined): boolean {
  if (symbol === undefined) return false;
  const declarations = symbol.declarations ?? [];
  if (declarations.length === 0) return false;
  return declarations.some(
    (declaration) =>
      ts.isPropertySignature(declaration) ||
      ts.isPropertyDeclaration(declaration) ||
      ts.isPropertyAssignment(declaration) ||
      ts.isShorthandPropertyAssignment(declaration),
  );
}

function calleeRootedInSymbols(
  expression: ts.Expression,
  symbols: ReadonlySet<ts.Symbol>,
  checker: ts.TypeChecker,
): boolean {
  const unwrapped = unwrapExpression(expression);
  if (ts.isIdentifier(unwrapped)) {
    const symbol = checker.getSymbolAtLocation(unwrapped);
    return symbol !== undefined && symbols.has(symbol);
  }
  if (ts.isPropertyAccessExpression(unwrapped)) {
    if (!isPropertyLikeSymbol(checker.getSymbolAtLocation(unwrapped.name))) return false;
    return calleeRootedInSymbols(unwrapped.expression, symbols, checker);
  }
  if (ts.isElementAccessExpression(unwrapped)) {
    return calleeRootedInSymbols(unwrapped.expression, symbols, checker);
  }
  if (ts.isBinaryExpression(unwrapped)) {
    return (
      calleeRootedInSymbols(unwrapped.left, symbols, checker) ||
      calleeRootedInSymbols(unwrapped.right, symbols, checker)
    );
  }
  if (ts.isConditionalExpression(unwrapped)) {
    return (
      calleeRootedInSymbols(unwrapped.condition, symbols, checker) ||
      calleeRootedInSymbols(unwrapped.whenTrue, symbols, checker) ||
      calleeRootedInSymbols(unwrapped.whenFalse, symbols, checker)
    );
  }
  return false;
}

/** Whether a callable directly invokes a callback parameter or calls a callback-dependent helper. */
function bodyNeedsCallAnalysis(body: ts.Node, analysis: Analysis): boolean {
  const content = bodyContent(body);
  const callbackSymbols = new Set<ts.Symbol>();
  const parameters = functionParameters(body) ?? [];
  for (const parameter of parameters) {
    collectBindingSymbols(parameter.name, analysis.checker, callbackSymbols);
  }

  const declarations: ts.VariableDeclaration[] = [];
  const collectDeclarations = (node: ts.Node): void => {
    if (
      node !== content &&
      (ts.isFunctionDeclaration(node) ||
        ts.isFunctionExpression(node) ||
        ts.isArrowFunction(node) ||
        ts.isMethodDeclaration(node) ||
        ts.isClassLike(node))
    ) {
      return;
    }
    if (ts.isVariableDeclaration(node)) declarations.push(node);
    ts.forEachChild(node, collectDeclarations);
  };
  collectDeclarations(content);

  let changed = true;
  while (changed) {
    changed = false;
    for (const declaration of declarations) {
      if (
        declaration.initializer === undefined ||
        !expressionMentionsSymbols(declaration.initializer, callbackSymbols, analysis.checker)
      ) {
        continue;
      }
      const before = callbackSymbols.size;
      collectBindingSymbols(declaration.name, analysis.checker, callbackSymbols);
      if (callbackSymbols.size !== before) changed = true;
    }
  }

  let found = false;
  const visit = (node: ts.Node): void => {
    if (found) return;
    if (
      (node !== content &&
        (ts.isFunctionDeclaration(node) ||
          ts.isFunctionExpression(node) ||
          ts.isArrowFunction(node) ||
          ts.isMethodDeclaration(node) ||
          ts.isClassLike(node))) ||
      ts.isClassLike(node)
    ) {
      return;
    }
    if (ts.isCallExpression(node)) {
      const target = targetForExpression(analysis, node.expression);
      if (target !== undefined && analysis.callDependent.has(target)) {
        found = true;
        return;
      }
      if (
        callbackSymbols.size > 0 &&
        (target === undefined || !analysis.bodies.has(target)) &&
        calleeRootedInSymbols(node.expression, callbackSymbols, analysis.checker)
      ) {
        found = true;
        return;
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(content);
  return found;
}

interface AbstractValue {
  /** Local/imported function symbols this value may name. */
  symbols: Set<ts.Symbol>;
  /** Inline functions or other values known to spawn when invoked. */
  spawnCapable: boolean;
  /** A value whose callback identity cannot be resolved. */
  unknown: boolean;
  /** An unresolved non-callback value such as a call result or opaque object. */
  opaque: boolean;
  mayBeUndefined: boolean;
  /** Whether this is a known object shape whose missing properties are undefined. */
  object: boolean;
  props: Map<string, AbstractValue>;
}

type CallbackEnv = Map<ts.Symbol, AbstractValue>;

interface CallAnalysisState {
  activeNodes: Set<ts.Node>;
}

function abstractValue(overrides: Partial<AbstractValue> = {}): AbstractValue {
  return {
    symbols: overrides.symbols ?? new Set(),
    spawnCapable: overrides.spawnCapable ?? false,
    unknown: overrides.unknown ?? false,
    opaque: overrides.opaque ?? false,
    mayBeUndefined: overrides.mayBeUndefined ?? false,
    object: overrides.object ?? false,
    props: overrides.props ?? new Map(),
  };
}

function undefinedValue(): AbstractValue {
  return abstractValue({ mayBeUndefined: true });
}

function unknownCallbackValue(): AbstractValue {
  return abstractValue({ unknown: true, mayBeUndefined: true });
}

function opaqueValue(): AbstractValue {
  return abstractValue({ opaque: true, mayBeUndefined: true });
}

function symbolValue(symbol: ts.Symbol): AbstractValue {
  return abstractValue({ symbols: new Set([symbol]) });
}

function unionValues(values: readonly AbstractValue[]): AbstractValue {
  const result = abstractValue();
  for (const value of values) {
    for (const symbol of value.symbols) result.symbols.add(symbol);
    result.spawnCapable ||= value.spawnCapable;
    result.unknown ||= value.unknown;
    result.opaque ||= value.opaque;
    result.mayBeUndefined ||= value.mayBeUndefined;
    result.object ||= value.object;
    for (const [key, prop] of value.props) {
      const existing = result.props.get(key);
      result.props.set(key, existing === undefined ? prop : unionValues([existing, prop]));
    }
  }
  return result;
}

function propertyNameText(name: ts.PropertyName): string | undefined {
  if (ts.isIdentifier(name) || ts.isStringLiteralLike(name) || ts.isNumericLiteral(name)) {
    return name.text;
  }
  return undefined;
}

function propertyValue(value: AbstractValue, key: string): AbstractValue {
  const known = value.props.get(key);
  if (known !== undefined) {
    return value.unknown ? unionValues([known, unknownCallbackValue()]) : known;
  }
  if (value.object && !value.unknown && !value.opaque) return undefinedValue();
  if (value.unknown) return unknownCallbackValue();
  return abstractValue();
}

function evaluateExpression(
  expression: ts.Expression,
  env: CallbackEnv,
  analysis: Analysis,
): AbstractValue {
  const unwrapped = unwrapExpression(expression);

  if (ts.isIdentifier(unwrapped)) {
    if (unwrapped.text === 'undefined') return undefinedValue();
    const symbol = analysis.checker.getSymbolAtLocation(unwrapped);
    if (symbol !== undefined && env.has(symbol)) return env.get(symbol)!;
    const target = targetForExpression(analysis, unwrapped);
    if (
      target !== undefined &&
      (analysis.bodies.has(target) || analysis.capable.has(target))
    ) {
      return symbolValue(target);
    }
    return abstractValue();
  }

  if (ts.isPropertyAccessExpression(unwrapped)) {
    return propertyValue(
      evaluateExpression(unwrapped.expression, env, analysis),
      unwrapped.name.text,
    );
  }

  if (ts.isElementAccessExpression(unwrapped)) {
    const argument = unwrapped.argumentExpression;
    if (argument !== undefined && ts.isStringLiteralLike(argument)) {
      return propertyValue(
        evaluateExpression(unwrapped.expression, env, analysis),
        argument.text,
      );
    }
    return unknownCallbackValue();
  }

  if (ts.isObjectLiteralExpression(unwrapped)) {
    let unknown = false;
    const props = new Map<string, AbstractValue>();
    for (const property of unwrapped.properties) {
      if (ts.isPropertyAssignment(property)) {
        const key = propertyNameText(property.name);
        if (key === undefined) unknown = true;
        else props.set(key, evaluateExpression(property.initializer, env, analysis));
      } else if (ts.isShorthandPropertyAssignment(property)) {
        const valueSymbol = analysis.checker.getShorthandAssignmentValueSymbol(property);
        props.set(
          property.name.text,
          valueSymbol !== undefined && env.has(valueSymbol)
            ? env.get(valueSymbol)!
            : evaluateExpression(property.name, env, analysis),
        );
      } else if (ts.isSpreadAssignment(property)) {
        unknown = true;
      } else if (ts.isMethodDeclaration(property) && property.body !== undefined) {
        const key = propertyNameText(property.name);
        if (key === undefined) unknown = true;
        else {
          props.set(
            key,
            abstractValue({
              spawnCapable: nodeReachesSpawnBase(property.body, analysis, false),
            }),
          );
        }
      }
    }
    return abstractValue({ object: true, unknown, props });
  }

  if (ts.isArrowFunction(unwrapped) || ts.isFunctionExpression(unwrapped)) {
    return abstractValue({
      spawnCapable: nodeReachesSpawnBase(unwrapped.body, analysis, false),
    });
  }

  if (ts.isBinaryExpression(unwrapped)) {
    const operator = unwrapped.operatorToken.kind;
    if (
      operator === ts.SyntaxKind.QuestionQuestionToken ||
      operator === ts.SyntaxKind.BarBarToken
    ) {
      const left = evaluateExpression(unwrapped.left, env, analysis);
      const right = evaluateExpression(unwrapped.right, env, analysis);
      if (operator === ts.SyntaxKind.QuestionQuestionToken) {
        return left.mayBeUndefined ? unionValues([left, right]) : left;
      }
      const knownTruthy =
        left.symbols.size > 0 || left.spawnCapable || left.object;
      return left.mayBeUndefined || left.unknown || !knownTruthy
        ? unionValues([left, right])
        : left;
    }
  }

  if (ts.isConditionalExpression(unwrapped)) {
    return unionValues([
      evaluateExpression(unwrapped.whenTrue, env, analysis),
      evaluateExpression(unwrapped.whenFalse, env, analysis),
    ]);
  }

  if (
    ts.isNumericLiteral(unwrapped) ||
    ts.isStringLiteralLike(unwrapped) ||
    unwrapped.kind === ts.SyntaxKind.TrueKeyword ||
    unwrapped.kind === ts.SyntaxKind.FalseKeyword ||
    unwrapped.kind === ts.SyntaxKind.NullKeyword ||
    (ts.isPrefixUnaryExpression(unwrapped) &&
      ts.isNumericLiteral(unwrapped.operand))
  ) {
    return abstractValue();
  }

  if (ts.isCallExpression(unwrapped) || ts.isNewExpression(unwrapped)) {
    return opaqueValue();
  }

  return opaqueValue();
}

function bindPattern(
  pattern: ts.BindingName,
  value: AbstractValue,
  env: CallbackEnv,
  analysis: Analysis,
): void {
  if (ts.isIdentifier(pattern)) {
    const symbol = analysis.checker.getSymbolAtLocation(pattern);
    if (symbol !== undefined) env.set(symbol, value);
    return;
  }
  if (!ts.isObjectBindingPattern(pattern)) return;

  for (const element of pattern.elements) {
    if (element.dotDotDotToken !== undefined) continue;
    const key =
      element.propertyName !== undefined
        ? propertyNameText(element.propertyName)
        : ts.isIdentifier(element.name) ||
            ts.isStringLiteralLike(element.name) ||
            ts.isNumericLiteral(element.name)
          ? element.name.text
          : undefined;
    let prop = key === undefined ? unknownCallbackValue() : propertyValue(value, key);
    if (element.initializer !== undefined && prop.mayBeUndefined) {
      prop = unionValues([prop, evaluateExpression(element.initializer, env, analysis)]);
    }
    bindPattern(element.name, prop, env, analysis);
  }
}

function functionParameters(node: ts.Node): readonly ts.ParameterDeclaration[] | undefined {
  if (
    ts.isFunctionDeclaration(node) ||
    ts.isFunctionExpression(node) ||
    ts.isArrowFunction(node) ||
    ts.isMethodDeclaration(node) ||
    ts.isConstructorDeclaration(node) ||
    ts.isGetAccessorDeclaration(node) ||
    ts.isSetAccessorDeclaration(node)
  ) {
    return node.parameters;
  }
  return undefined;
}

function bindCallParameters(
  bodyNode: ts.Node,
  args: readonly AbstractValue[],
  analysis: Analysis,
): CallbackEnv {
  const env: CallbackEnv = new Map();
  const parameters = functionParameters(bodyNode) ?? [];
  parameters.forEach((parameter, index) => {
    let value: AbstractValue;
    if (parameter.dotDotDotToken !== undefined) {
      value = unknownCallbackValue();
    } else if (index < args.length) {
      value = args[index]!;
    } else {
      value = undefinedValue();
    }
    if (parameter.initializer !== undefined && value.mayBeUndefined) {
      value = unionValues([
        value,
        evaluateExpression(parameter.initializer, env, analysis),
      ]);
    }
    bindPattern(parameter.name, value, env, analysis);
  });
  return env;
}

function expressionRootedInEnv(
  expression: ts.Expression,
  env: CallbackEnv,
  analysis: Analysis,
): boolean {
  const unwrapped = unwrapExpression(expression);
  if (ts.isIdentifier(unwrapped)) {
    const symbol = analysis.checker.getSymbolAtLocation(unwrapped);
    return symbol !== undefined && env.has(symbol);
  }
  if (ts.isPropertyAccessExpression(unwrapped)) {
    if (
      !isPropertyLikeSymbol(analysis.checker.getSymbolAtLocation(unwrapped.name))
    ) {
      return false;
    }
    return expressionRootedInEnv(unwrapped.expression, env, analysis);
  }
  if (ts.isElementAccessExpression(unwrapped)) {
    return expressionRootedInEnv(unwrapped.expression, env, analysis);
  }
  if (ts.isBinaryExpression(unwrapped)) {
    return (
      expressionRootedInEnv(unwrapped.left, env, analysis) ||
      expressionRootedInEnv(unwrapped.right, env, analysis)
    );
  }
  if (ts.isConditionalExpression(unwrapped)) {
    return (
      expressionRootedInEnv(unwrapped.condition, env, analysis) ||
      expressionRootedInEnv(unwrapped.whenTrue, env, analysis) ||
      expressionRootedInEnv(unwrapped.whenFalse, env, analysis)
    );
  }
  return false;
}

function callableReachesSpawn(
  symbol: ts.Symbol,
  args: readonly AbstractValue[],
  callNode: ts.Node,
  analysis: Analysis,
  state: CallAnalysisState,
): boolean {
  if (analysis.capable.has(symbol)) return true;
  if (!analysis.callDependent.has(symbol)) return false;
  const bodies = analysis.bodies.get(symbol);
  if (bodies === undefined || state.activeNodes.has(callNode)) return false;
  state.activeNodes.add(callNode);
  try {
    for (const body of bodies) {
      const env = bindCallParameters(body, args, analysis);
      if (nodeWithEnvReachesSpawn(body, env, analysis, state, false)) return true;
    }
    return false;
  } finally {
    state.activeNodes.delete(callNode);
  }
}

function callValueReachesSpawn(
  value: AbstractValue,
  args: readonly AbstractValue[],
  callNode: ts.CallExpression,
  analysis: Analysis,
  state: CallAnalysisState,
): boolean {
  if (value.unknown || value.spawnCapable) return true;
  for (const symbol of value.symbols) {
    if (callableReachesSpawn(symbol, args, callNode, analysis, state)) return true;
  }
  return false;
}

function callReachesSpawn(
  call: ts.CallExpression,
  env: CallbackEnv,
  analysis: Analysis,
  state: CallAnalysisState,
): boolean {
  const names = analysis.spawnNames.get(call.getSourceFile());
  if (names !== undefined && isSpawnCall(call, names)) return true;

  const args = call.arguments.map((argument) =>
    evaluateExpression(argument, env, analysis),
  );
  const target = targetForExpression(analysis, call.expression);
  if (target !== undefined) {
    if (analysis.capable.has(target)) return true;
    if (analysis.bodies.has(target)) {
      return callableReachesSpawn(target, args, call, analysis, state);
    }
  }

  if (expressionRootedInEnv(call.expression, env, analysis)) {
    const value = evaluateExpression(call.expression, env, analysis);
    if (callValueReachesSpawn(value, args, call, analysis, state)) return true;
  }
  return false;
}

/** Call-site-aware spawn check used for test bodies and resolved helper invocations. */
function nodeWithEnvReachesSpawn(
  node: ts.Node,
  env: CallbackEnv,
  analysis: Analysis,
  state: CallAnalysisState,
  constructCapableClasses: boolean,
): boolean {
  if (ts.isVariableDeclaration(node) && node.initializer !== undefined) {
    const initializer = unwrapExpression(node.initializer);
    let value = evaluateExpression(initializer, env, analysis);
    if (
      ts.isIdentifier(node.name) &&
      (ts.isArrowFunction(initializer) ||
        ts.isFunctionExpression(initializer) ||
        ts.isClassExpression(initializer))
    ) {
      const symbol = analysis.checker.getSymbolAtLocation(node.name);
      if (symbol !== undefined) value = unionValues([value, symbolValue(symbol)]);
    }
    bindPattern(node.name, value, env, analysis);
  }

  if (ts.isCallExpression(node)) {
    if (callReachesSpawn(node, env, analysis, state)) return true;
  } else if (ts.isNewExpression(node)) {
    const target = targetForExpression(analysis, node.expression);
    if (
      target !== undefined &&
      (analysis.constructorCapable.has(target) ||
        (constructCapableClasses && analysis.capable.has(target)))
    ) {
      return true;
    }
  }

  let found = false;
  ts.forEachChild(node, (child) => {
    if (!found && nodeWithEnvReachesSpawn(child, env, analysis, state, constructCapableClasses)) {
      found = true;
    }
  });
  return found;
}

function bodySpawns(
  expression: ts.Expression | undefined,
  analysis: Analysis,
): boolean {
  if (expression === undefined) return false;
  const unwrapped = unwrapExpression(expression);
  const state: CallAnalysisState = { activeNodes: new Set() };
  if (!ts.isArrowFunction(unwrapped) && !ts.isFunctionExpression(unwrapped)) {
    const target = targetForExpression(analysis, unwrapped);
    if (target !== undefined) {
      if (analysis.capable.has(target)) return true;
      if (analysis.bodies.has(target)) {
        return callableReachesSpawn(target, [], unwrapped, analysis, state);
      }
    }
  }
  return nodeWithEnvReachesSpawn(unwrapped, new Map(), analysis, state, false);
}

function buildRegistration(
  node: ts.CallExpression,
  name: string,
  args: ts.NodeArray<ts.Expression>,
): Registration {
  const titleArg = args[0];
  const title =
    titleArg !== undefined && ts.isStringLiteralLike(titleArg)
      ? titleArg.text
      : (titleArg?.getText() ?? '<unknown>');
  return {
    node,
    name,
    title,
    callback: args[1],
    timeout: args[2],
  };
}

/** Whether an identifier names a test root or a same-file alias of one. */
function isTestRoot(name: string, aliases: Set<string>): boolean {
  return TEST_ROOTS.has(name) || aliases.has(name);
}

/** Whether an alias initializer names a test function or a curried factory result. */
function isTestAliasInitializer(expression: ts.Expression, aliases: Set<string>): boolean {
  if (ts.isIdentifier(expression)) return isTestRoot(expression.text, aliases);
  if (!ts.isCallExpression(expression)) return false;
  const parts = calleeParts(expression.expression);
  if (parts === null || !isTestRoot(parts[0] ?? '', aliases)) return false;
  const method = parts[parts.length - 1] ?? '';
  return parts.length > 1 && FACTORY_METHODS.has(method);
}

/**
 * Same-file names bound to a test registration function.
 *
 * Resolve to a fixpoint so `const b = a` follows `const a = it`, and accept
 * curried factory results such as `const posixIt = it.skipIf(cond)`. Names are
 * file-wide, not lexical: a shadowed same-named callable can therefore be
 * attributed as a test, which only over-approximates the required bound.
 */
function testAliases(sourceFile: ts.SourceFile): Set<string> {
  const declarations: ts.VariableDeclaration[] = [];
  const collect = (node: ts.Node): void => {
    if (ts.isVariableDeclaration(node)) declarations.push(node);
    ts.forEachChild(node, collect);
  };
  collect(sourceFile);

  const aliases = new Set<string>();
  let changed = true;
  while (changed) {
    changed = false;
    for (const declaration of declarations) {
      if (!ts.isIdentifier(declaration.name)) continue;
      const name = declaration.name.text;
      if (aliases.has(name) || declaration.initializer === undefined) continue;
      if (!isTestAliasInitializer(declaration.initializer, aliases)) continue;
      aliases.add(name);
      changed = true;
    }
  }
  return aliases;
}

/** Recognize a direct or curried Vitest test registration, never its factory call. */
function registration(
  node: ts.CallExpression,
  aliases: Set<string>,
): Registration | null {
  const parts = calleeParts(node.expression);
  if (parts !== null && isTestRoot(parts[0] ?? '', aliases)) {
    const method = parts[parts.length - 1] ?? '';
    if (parts.length > 1 && FACTORY_METHODS.has(method)) return null;
    return buildRegistration(node, parts.join('.'), node.arguments);
  }

  if (!ts.isCallExpression(node.expression)) return null;
  const inner = calleeParts(node.expression.expression);
  if (inner === null || !isTestRoot(inner[0] ?? '', aliases)) return null;
  const method = inner[inner.length - 1] ?? '';
  if (inner.length === 1 || !FACTORY_METHODS.has(method)) return null;
  return buildRegistration(node, `${inner.join('.')}(...)`, node.arguments);
}

function hasExplicitTimeout(expression: ts.Expression | undefined): boolean {
  if (expression === undefined) return false;
  if (ts.isNumericLiteral(expression)) {
    return Number(expression.text.replaceAll('_', '')) > 0;
  }
  if (ts.isPrefixUnaryExpression(expression) && ts.isNumericLiteral(expression.operand)) {
    const value = Number(expression.operand.text.replaceAll('_', ''));
    return expression.operator !== ts.SyntaxKind.MinusToken && value > 0;
  }
  if (ts.isIdentifier(expression)) return expression.text !== 'undefined';
  // Any other expression is an explicit bound (for example TEST_TIMEOUT or
  // DAEMON_START_TIMEOUT_MS + WAIT_TIMEOUT_MS); the typechecker validates its type.
  return true;
}

/** Scan a set of virtual files and their relative imports for unbounded spawning tests. */
export function scanSources(files: ReadonlyMap<string, string>): TimeoutOffender[] {
  const virtual = new Map<string, string>();
  const display = new Map<string, string>();
  const roots: string[] = [];
  for (const [fileName, source] of files) {
    const absolute = path.resolve(VIRTUAL_ROOT, fileName);
    virtual.set(absolute, source);
    display.set(absolute, fileName);
    roots.push(absolute);
  }
  return scanProgram(createProgramFor(virtual, roots), display);
}

/** Scan one source string, without resolving imports outside that source. */
export function scanSource(file: string, source: string): TimeoutOffender[] {
  return scanSources(new Map([[file, source]]));
}

/** Scan every `.ts` file under one test directory and its local imports. */
export function scanServerTests(dir: string): TimeoutOffender[] {
  const files = walkFiles(dir).filter((file) => file.endsWith('.ts'));
  const roots = files.map((file) => path.join(dir, file));
  const display = new Map(
    files.map((file) => [path.resolve(dir, file), file]),
  );
  return scanProgram(createProgramFor(new Map(), roots), display);
}

function scanProgram(
  program: ts.Program,
  display: ReadonlyMap<string, string>,
): TimeoutOffender[] {
  const checker = program.getTypeChecker();
  const analysis = analyzeProgram(program, checker);
  const offenders: TimeoutOffender[] = [];

  for (const sourceFile of program.getSourceFiles()) {
    const file = display.get(path.resolve(sourceFile.fileName));
    if (file === undefined) continue;
    const aliases = testAliases(sourceFile);

    const visit = (node: ts.Node): void => {
      if (ts.isCallExpression(node)) {
        const test = registration(node, aliases);
        if (test !== null && !test.name.endsWith('.todo')) {
          const integration = INTEGRATION_FILES.has(file);
          const spawns = bodySpawns(test.callback, analysis);
          if ((integration || spawns) && !hasExplicitTimeout(test.timeout)) {
            const line =
              sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile)).line + 1;
            offenders.push({
              file,
              line,
              title: test.title,
              reason: integration ? 'integration file' : 'spawns a process or builds the app',
            });
          }
        }
      }
      ts.forEachChild(node, visit);
    };

    visit(sourceFile);
  }
  return offenders;
}

function describeOffender(offender: TimeoutOffender): string {
  return (
    `${offender.file}:${offender.line} "${offender.title}" (${offender.reason}); ` +
    'add an explicit third it() argument such as 30_000 or TEST_TIMEOUT'
  );
}

const GUARD_MESSAGE =
  'every test in the four integration files, and every test that spawns a process or ' +
  'builds the app directly or through a local wrapper, must pass an explicit per-test timeout';

describe('server test timeout source guard', () => {
  it('requires a bound on every test in the four integration files', () => {
    const offenders = scanSource(
      'cutover.test.ts',
      [
        "import { it } from 'vitest';",
        "it('no bound', async () => {});",
        "it('numeric bound', async () => {}, 30_000);",
        "it('constant bound', async () => {}, TEST_TIMEOUT);",
        "it.skipIf(process.platform === 'win32')('curried no bound', async () => {});",
        "it.skipIf(process.platform === 'win32')('curried bound', async () => {}, TEST_TIMEOUT);",
        "it.todo('later');",
      ].join('\n'),
    );

    expect(offenders.map((offender) => offender.title)).toEqual([
      'no bound',
      'curried no bound',
    ]);
    expect(offenders.map(describeOffender)).toEqual([
      'cutover.test.ts:2 "no bound" (integration file); add an explicit third it() ' +
        'argument such as 30_000 or TEST_TIMEOUT',
      'cutover.test.ts:5 "curried no bound" (integration file); add an explicit third ' +
        'it() argument such as 30_000 or TEST_TIMEOUT',
    ]);
  });

  it('resolves a same-file alias in the four integration files', () => {
    const offenders = scanSource(
      'cutover.test.ts',
      [
        "import { it } from 'vitest';",
        "const posixIt = it.skipIf(process.platform === 'win32');",
        'const plainIt = it;',
        "posixIt('alias no bound', async () => {});",
        "posixIt('alias bound', async () => {}, 30_000);",
        "plainIt.todo('alias todo');",
      ].join('\n'),
    );

    expect(offenders.map((offender) => offender.title)).toEqual(['alias no bound']);
    expect(offenders.map(describeOffender)).toEqual([
      'cutover.test.ts:4 "alias no bound" (integration file); add an explicit third ' +
        'it() argument such as 30_000 or TEST_TIMEOUT',
    ]);
  });

  it('resolves aliases, alias chains, and factory aliases outside the integration files', () => {
    const offenders = scanSource(
      'fixture.test.ts',
      [
        "import { runProcess } from './run-process.js';",
        "import { it, test } from 'vitest';",
        "const posixIt = it.skipIf(process.platform === 'win32');",
        'const plainIt = it;',
        'const alsoTest = test;',
        'const chainedIt = plainIt;',
        'const eachIt = it.each([[1]]);',
        'const forIt = test.for([[1]]);',
        'let letIt = it;',
        "posixIt('alias spawns', async () => { await runProcess('node', ['-v']); });",
        "plainIt('plain alias spawns', async () => { await runProcess('node', ['-v']); });",
        "alsoTest('test alias spawns', async () => { await runProcess('node', ['-v']); });",
        "chainedIt('chained alias spawns', async () => { await runProcess('node', ['-v']); });",
        "eachIt('each alias spawns', async () => { await runProcess('node', ['-v']); });",
        "forIt('for alias spawns', async () => { await runProcess('node', ['-v']); });",
        "letIt('let alias spawns', async () => { await runProcess('node', ['-v']); });",
        "plainIt.skipIf(process.platform === 'win32')('curried alias spawns', async () => {",
        "  await runProcess('node', ['-v']);",
        '});',
        "plainIt.skipIf(process.platform === 'win32')('curried alias bounded', async () => {",
        "  await runProcess('node', ['-v']);",
        '}, 30_000);',
        "plainIt('alias bounded', async () => { await runProcess('node', ['-v']); }, 30_000);",
        "plainIt('alias fast', () => { expect(1).toBe(1); });",
      ].join('\n'),
    );

    expect(offenders.map((offender) => offender.title)).toEqual([
      'alias spawns',
      'plain alias spawns',
      'test alias spawns',
      'chained alias spawns',
      'each alias spawns',
      'for alias spawns',
      'let alias spawns',
      'curried alias spawns',
    ]);
    expect(offenders.every((offender) => offender.reason.includes('spawns a process'))).toBe(
      true,
    );
  });

  it('does not treat comment, string, or unrelated local names as aliases', () => {
    const offenders = scanSource(
      'cutover.test.ts',
      [
        "// const posixIt = it.skipIf(process.platform === 'win32');",
        'const note = "const posixIt = it.skipIf(process.platform === \'win32\')";',
        'const posixIt = (_title: string): string => note;',
        "posixIt('not a test');",
      ].join('\n'),
    );

    expect(offenders).toEqual([]);
  });

  it('requires a bound for direct spawns and makeApp outside the integration files', () => {
    const offenders = scanSource(
      'fixture.test.ts',
      [
        "import { execFileSync as git } from 'node:child_process';",
        "import * as cp from 'node:child_process';",
        "import { runProcess } from './run-process.js';",
        "import { it } from 'vitest';",
        "it('spawns through runProcess', async () => { await runProcess('node', ['-v']); });",
        "it('spawns through an alias', () => { git('git', ['status']); });",
        "it('spawns through a namespace', () => { cp.spawn('node', ['-v']); });",
        "it('builds the app', async () => { await makeApp(); });",
        "it('bounded spawn', async () => { await runProcess('node', ['-v']); }, 30_000);",
        "it('fast assertion', () => { expect(1).toBe(1); });",
      ].join('\n'),
    );

    expect(offenders.map((offender) => offender.title)).toEqual([
      'spawns through runProcess',
      'spawns through an alias',
      'spawns through a namespace',
      'builds the app',
    ]);
    expect(offenders.every((offender) => offender.reason.includes('spawns a process'))).toBe(
      true,
    );
  });

  it('follows same-file wrapper functions when deciding which tests spawn', () => {
    const offenders = scanSource(
      'fixture.test.ts',
      [
        "import { runProcess } from './run-process.js';",
        "import { it } from 'vitest';",
        'async function run() { await runProcess(process.execPath, ["-v"]); }',
        'async function runner() { await run(); }',
        'const arrowRun = () => runProcess(process.execPath, ["-v"]);',
        'function helper() { return 1; }',
        "it('one hop', async () => { await run(); });",
        "it('one hop bounded', async () => { await run(); }, 30_000);",
        "it('two hops', async () => { await runner(); });",
        "it('arrow helper', async () => { await arrowRun(); });",
        "it('no spawn', () => { expect(helper()).toBe(1); });",
        "it('mentions run() in a string', () => { expect('run()').toBe('run()'); });",
        '// run() only appears in this comment',
      ].join('\n'),
    );

    expect(offenders.map((offender) => offender.title)).toEqual([
      'one hop',
      'two hops',
      'arrow helper',
    ]);
  });

  it('requires a bound when a wrapper is called from a curried registration', () => {
    const offenders = scanSource(
      'fixture.test.ts',
      [
        "import { runProcess } from './run-process.js';",
        "import { it } from 'vitest';",
        'function run() { return runProcess(process.execPath, ["-v"]); }',
        "it.skipIf(process.platform === 'win32')('curried wrapper', async () => { await run(); });",
        "it.skipIf(process.platform === 'win32')('line bound', async () => { await run(); }, 30_000);",
      ].join('\n'),
    );

    expect(offenders.map((offender) => offender.title)).toEqual(['curried wrapper']);
  });

  it('follows imported and re-exported function wrappers', () => {
    const offenders = scanSources(
      new Map([
        [
          'fixture.test.ts',
          [
            "import { it } from 'vitest';",
            "import { run, runTwoHop } from './helper.js';",
            "import { pure } from './spawner.js';",
            "import runDefault from './default.js';",
            "import * as namespace from './namespace.js';",
            "import { run as barrelRun } from './barrel.js';",
            "it('imported one hop', () => { run(); });",
            "it('imported two hops', () => { runTwoHop(); });",
            "it('default import', () => { runDefault(); });",
            "it('namespace import', () => { namespace.runNamespace(); });",
            "it('re-exported helper', () => { barrelRun(); });",
            "it('bounded imported wrapper', () => { runTwoHop(); }, 30_000);",
            "it('pure imported helper', () => { expect(pure()).toBe(1); });",
          ].join('\n'),
        ],
        [
          'spawner.ts',
          [
            "import { spawn } from 'node:child_process';",
            "export function spawner() { spawn('node', ['-v']); }",
            'export function pure() { return 1; }',
          ].join('\n'),
        ],
        [
          'helper.ts',
          [
            "import { spawner } from './spawner.js';",
            'export function run() { spawner(); }',
            'export function runTwoHop() { run(); }',
          ].join('\n'),
        ],
        [
          'default.ts',
          [
            "import { spawner } from './spawner.js';",
            'export default function runDefault() { spawner(); }',
          ].join('\n'),
        ],
        [
          'namespace.ts',
          [
            "import { runTwoHop } from './helper.js';",
            'export function runNamespace() { runTwoHop(); }',
          ].join('\n'),
        ],
        ['barrel.ts', "export { run } from './helper.js';"],
      ]),
    );

    expect(offenders.map((offender) => offender.title)).toEqual([
      'imported one hop',
      'imported two hops',
      'default import',
      'namespace import',
      're-exported helper',
    ]);
  });

  it('follows local promisified spawn aliases in local and imported helpers', () => {
    const offenders = scanSources(
      new Map([
        [
          'fixture.test.ts',
          [
            "import { it } from 'vitest';",
            "import { execFile as gitExec } from 'node:child_process';",
            "import { promisify as wrap } from 'node:util';",
            "import { runGit, runGitTwoHop } from './helper.js';",
            "import { pure } from './unrelated.js';",
            'const git = wrap(gitExec);',
            "it('local promisified alias', () => { git('git', ['status']); });",
            "it('imported promisified alias', () => { runGit(); });",
            "it('imported two-hop promisified alias', () => { runGitTwoHop(); });",
            "it('bounded imported promisified alias', () => { runGit(); }, 30_000);",
            "it('unrelated promisify helper', () => { expect(pure()).toBe(1); });",
          ].join('\n'),
        ],
        [
          'helper.ts',
          [
            "import * as cp from 'node:child_process';",
            "import * as util from 'util';",
            'const exec = util.promisify(cp.execFile);',
            "export function runGit() { return exec('git', ['status']); }",
            'export function runGitTwoHop() { return runGit(); }',
          ].join('\n'),
        ],
        [
          'unrelated.ts',
          [
            "import { execFile } from 'node:child_process';",
            'function promisify(fn: unknown) { return fn; }',
            'const exec = promisify(execFile);',
            "export function pure() { return exec('git', ['status']); }",
          ].join('\n'),
        ],
      ]),
    );

    expect(offenders.map((offender) => offender.title)).toEqual([
      'local promisified alias',
      'imported promisified alias',
      'imported two-hop promisified alias',
    ]);
  });

  it('follows class methods, constructors, and helper aliases without flagging pure methods', () => {
    const offenders = scanSources(
      new Map([
        [
          'fixture.test.ts',
          [
            "import { it } from 'vitest';",
            "import { ConstructorSpawn, Store, parse } from './store.js';",
            "import { run } from './helper.js';",
            'const alias = run;',
            'function makeStore() { return new Store(); }',
            "it('method through this', () => { const store = new Store(); store.ensure(); });",
            "it('method bounded', () => { new Store().ensure(); }, 30_000);",
            "it('pure method', () => { expect(new Store().list()).toEqual([]); });",
            "it('constructor spawns', () => { new ConstructorSpawn(); });",
            "it('helper alias', () => { alias(); });",
            "it('factory returning a store', () => { makeStore(); });",
            "it('pure imported helper', () => { expect(parse()).toBe(1); });",
          ].join('\n'),
        ],
        [
          'store.ts',
          [
            "import { spawn } from 'node-pty';",
            'export class Store {',
            "  create() { spawn('node', ['-v']); }",
            '  ensure() { this.create(); }',
            '  list() { return []; }',
            '}',
            'export class ConstructorSpawn {',
            "  constructor() { spawn('node', ['-v']); }",
            '}',
            'export function parse() { return 1; }',
          ].join('\n'),
        ],
        [
          'helper.ts',
          [
            "import { spawn } from 'node:child_process';",
            "export function run() { spawn('node', ['-v']); }",
          ].join('\n'),
        ],
      ]),
    );

    expect(offenders.map((offender) => offender.title)).toEqual([
      'method through this',
      'constructor spawns',
      'helper alias',
      'factory returning a store',
    ]);
  });

  it('terminates on cyclic local imports', () => {
    const offenders = scanSources(
      new Map([
        [
          'fixture.test.ts',
          [
            "import { it } from 'vitest';",
            "import { a } from './a.js';",
            "it('cycle without spawn', () => { a(); });",
          ].join('\n'),
        ],
        [
          'a.ts',
          [
            "import { b } from './b.js';",
            'export function a() { b(); }',
          ].join('\n'),
        ],
        [
          'b.ts',
          [
            "import { a } from './a.js';",
            'export function b() { a(); }',
          ].join('\n'),
        ],
      ]),
    );

    expect(offenders).toEqual([]);
  });

  it('attributes defaulted and forwarded callback parameters without flagging fake runners', () => {
    const offenders = scanSources(
      new Map([
        [
          'fixture.test.ts',
          [
            "import { runProcess } from './run-process.js';",
            "import { it } from 'vitest';",
            'type Runner = (repo: string) => Promise<unknown>;',
            "async function defaultRunner() { await runProcess('git', ['status']); }",
            'async function fakeGit() { return ""; }',
            'function prepareRepo(repo: string, git: Runner = defaultRunner) { return git(repo); }',
            'function decideLegacyRow(input: { repo: string; git?: Runner }) {',
            '  const git = input.git ?? defaultRunner;',
            '  return git(input.repo);',
            '}',
            'function migrateRepo(input: { repo: string; git?: Runner }) {',
            '  const git = input.git ?? defaultRunner;',
            '  return decideLegacyRow({ repo: input.repo, git });',
            '}',
            'function retireLegacyBranch(input: { repo: string; git?: Runner }) {',
            '  const git = input.git ?? defaultRunner;',
            '  return prepareRepo(input.repo, git);',
            '}',
            'function positional(input: { repo: string; git?: Runner }) {',
            '  const git = input.git || defaultRunner;',
            '  return prepareRepo(input.repo, git);',
            '}',
            'function migrateHop(input: { repo: string; git?: Runner }) { return migrateRepo(input); }',
            'function runDefault() { return prepareRepo("r"); }',
            'function runFake() { return prepareRepo("r", fakeGit); }',
            'function unknownGit(): Runner { return JSON.parse("null") as Runner; }',
            'function cycleA(input: { repo: string; git?: Runner }): Promise<unknown> {',
            '  return cycleB(input);',
            '}',
            'function cycleB(input: { repo: string; git?: Runner }): Promise<unknown> {',
            '  return input.git === undefined ? cycleA(input) : input.git(input.repo);',
            '}',
            "it('default positional', () => prepareRepo('r'));",
            "it('explicit undefined positional', () => prepareRepo('r', undefined));",
            "it('default object property', () => migrateRepo({ repo: 'r' }));",
            "it('explicit undefined property', () => decideLegacyRow({ repo: 'r', git: undefined }));",
            "it('or fallback', () => positional({ repo: 'r' }));",
            "it('multi hop', () => migrateHop({ repo: 'r' }));",
            "it('default retire helper', () => retireLegacyBranch({ repo: 'r' }));",
            "it('zero-param default helper', () => runDefault());",
            "it('unresolved value', () => prepareRepo('r', unknownGit()));",
            "it('fake object property', () => migrateRepo({ repo: 'r', git: fakeGit }));",
            "it('fake positional', () => prepareRepo('r', fakeGit));",
            "it('fake or fallback', () => positional({ repo: 'r', git: fakeGit }));",
            "it('fake through helper', () => migrateHop({ repo: 'r', git: fakeGit }));",
            "it('fake retire helper', () => retireLegacyBranch({ repo: 'r', git: fakeGit }));",
            "it('zero-param fake helper', () => runFake());",
            "it('fake cycle', () => cycleA({ repo: 'r', git: fakeGit }));",
            "it('bounded default', () => prepareRepo('r'), 30_000);",
          ].join('\n'),
        ],
        [
          'run-process.ts',
          'export async function runProcess() { return ""; }',
        ],
      ]),
    );

    expect(offenders.map((offender) => offender.title)).toEqual([
      'default positional',
      'explicit undefined positional',
      'default object property',
      'explicit undefined property',
      'or fallback',
      'multi hop',
      'default retire helper',
      'zero-param default helper',
      'unresolved value',
    ]);
  });

  it('accepts positive literals and constants but rejects non-bounds', () => {
    const offenders = scanSource(
      'cutover.test.ts',
      [
        "import { it } from 'vitest';",
        "it('positive literal', async () => {}, 15_000);",
        "it('identifier', async () => {}, TEST_TIMEOUT);",
        "it('member', async () => {}, TIMEOUTS.test);",
        "it('computed', async () => {}, START_TIMEOUT + WAIT_TIMEOUT);",
        "it('zero', async () => {}, 0);",
        "it('negative', async () => {}, -1);",
        "it('undefined', async () => {}, undefined);",
      ].join('\n'),
    );

    expect(offenders.map((offender) => offender.title)).toEqual([
      'zero',
      'negative',
      'undefined',
    ]);
  });

  it('finds every unbounded integration or process-spawning test', () => {
    const offenders: TimeoutOffender[] = [];
    offenders.push(...scanServerTests(testDir));

    expect(offenders.map(describeOffender), GUARD_MESSAGE).toEqual([]);
  }, 30_000);
});
