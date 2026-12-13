import { readFileSync } from 'node:fs';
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

  for (const statement of sourceFile.statements) {
    if (!ts.isImportDeclaration(statement)) continue;
    const moduleSpecifier = statement.moduleSpecifier;
    if (!ts.isStringLiteral(moduleSpecifier)) continue;
    const childProcess = CHILD_PROCESS_MODULES.has(moduleSpecifier.text);
    const runProcess = RUN_PROCESS_MODULES.has(moduleSpecifier.text);
    if (!childProcess && !runProcess) continue;

    const importClause = statement.importClause;
    if (importClause === undefined) continue;
    if (childProcess && importClause.name !== undefined) {
      namespaces.add(importClause.name.text);
    }

    const bindings = importClause.namedBindings;
    if (bindings === undefined) continue;
    if (childProcess && ts.isNamespaceImport(bindings)) {
      namespaces.add(bindings.name.text);
      continue;
    }
    if (!ts.isNamedImports(bindings)) continue;
    for (const element of bindings.elements) {
      const imported = (element.propertyName ?? element.name).text;
      if (childProcess && CHILD_PROCESS_APIS.has(imported)) {
        direct.add(element.name.text);
      }
      if (runProcess && imported === 'runProcess') {
        direct.add(element.name.text);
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
    return names.namespaces.has(parts[0] ?? '') && CHILD_PROCESS_APIS.has(parts[1] ?? '');
  }
  return false;
}

/** Collect same-file `function` declarations and function-valued `const`/`let` names. */
function collectHelpers(sourceFile: ts.SourceFile): Map<string, ts.Node[]> {
  const helpers = new Map<string, ts.Node[]>();
  const add = (name: string, value: ts.Node): void => {
    const existing = helpers.get(name);
    if (existing === undefined) helpers.set(name, [value]);
    else existing.push(value);
  };
  const visit = (node: ts.Node): void => {
    if (ts.isFunctionDeclaration(node) && node.name !== undefined) {
      add(node.name.text, node);
    } else if (
      ts.isVariableDeclaration(node) &&
      ts.isIdentifier(node.name) &&
      node.initializer !== undefined &&
      (ts.isArrowFunction(node.initializer) || ts.isFunctionExpression(node.initializer))
    ) {
      add(node.name.text, node.initializer);
    }
    ts.forEachChild(node, visit);
  };
  visit(sourceFile);
  return helpers;
}

/** Whether a node calls a spawn API or a helper already known to reach one. */
function nodeReachesSpawn(
  node: ts.Node,
  names: SpawnNames,
  capable: ReadonlySet<string>,
): boolean {
  let found = false;
  const visit = (child: ts.Node): void => {
    if (found) return;
    if (ts.isCallExpression(child)) {
      if (isSpawnCall(child, names)) {
        found = true;
        return;
      }
      const parts = calleeParts(child.expression);
      if (parts !== null && parts.length === 1 && capable.has(parts[0] ?? '')) {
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
 * Same-file helpers that reach a spawn, including multi-hop chains. A name with several
 * definitions is capable when any of them is, which can only require an extra bound.
 */
function capableHelpers(sourceFile: ts.SourceFile, names: SpawnNames): Set<string> {
  const helpers = collectHelpers(sourceFile);
  const capable = new Set<string>();
  let changed = true;
  while (changed) {
    changed = false;
    for (const [name, values] of helpers) {
      if (capable.has(name)) continue;
      if (values.some((value) => nodeReachesSpawn(value, names, capable))) {
        capable.add(name);
        changed = true;
      }
    }
  }
  return capable;
}

function bodySpawns(
  expression: ts.Expression | undefined,
  names: SpawnNames,
  capable: ReadonlySet<string>,
): boolean {
  return expression !== undefined && nodeReachesSpawn(expression, names, capable);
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

/**
 * Scan one source string for test registrations that should carry a bound.
 *
 * Spawn detection follows helper functions defined in the same file, including
 * multi-hop chains (`run()` around `runProcess`, `gitRepo()` around `execFileSync`), so a
 * test that spawns only through a local wrapper is still attributed to the test. It also
 * resolves same-file test-registration aliases such as
 * `const posixIt = it.skipIf(...)`. It does not resolve imported production helpers
 * (`ensureWorktree`, `migrateRepo`, ...), helpers imported from other test files,
 * object-literal or class methods, wrapper aliases (`const r = run`), higher-order
 * passing, imported/modifier test aliases, or assignments after declaration; those stay
 * out of static reach. The four integration files are covered wholesale regardless of
 * body.
 */
export function scanSource(file: string, source: string): TimeoutOffender[] {
  const sourceFile = ts.createSourceFile(
    file,
    source,
    ts.ScriptTarget.Latest,
    true,
    ts.ScriptKind.TS,
  );
  const names = spawnNames(sourceFile);
  const capable = capableHelpers(sourceFile, names);
  const aliases = testAliases(sourceFile);
  const offenders: TimeoutOffender[] = [];

  const visit = (node: ts.Node): void => {
    if (ts.isCallExpression(node)) {
      const test = registration(node, aliases);
      if (test !== null && !test.name.endsWith('.todo')) {
        const integration = INTEGRATION_FILES.has(file);
        const spawns = bodySpawns(test.callback, names, capable);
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
  return offenders;
}

function describeOffender(offender: TimeoutOffender): string {
  return (
    `${offender.file}:${offender.line} "${offender.title}" (${offender.reason}); ` +
    'add an explicit third it() argument such as 30_000 or TEST_TIMEOUT'
  );
}

const GUARD_MESSAGE =
  'every test in the four integration files, and every test that directly spawns ' +
  'a process or builds the app, must pass an explicit per-test timeout';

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

  it('does not attribute imported production helpers to the test', () => {
    const offenders = scanSource(
      'fixture.test.ts',
      [
        "import { ensureWorktree } from '../src/clarify/worktree.js';",
        "import { it } from 'vitest';",
        "it('imported helper', async () => { await ensureWorktree({ requestId: 'r' }); });",
      ].join('\n'),
    );

    expect(offenders).toEqual([]);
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
    for (const file of walkFiles(testDir)) {
      if (!file.endsWith('.ts')) continue;
      offenders.push(...scanSource(file, readFileSync(path.join(testDir, file), 'utf8')));
    }

    expect(offenders.map(describeOffender), GUARD_MESSAGE).toEqual([]);
  }, 30_000);
});
