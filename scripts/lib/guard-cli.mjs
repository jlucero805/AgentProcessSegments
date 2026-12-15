// Shared CLI and AST scaffolding for the static web-test guards.
//
// Each guard supplies its own repository root, usage text, scanner, and
// violation formatter; this module owns the common --root/--help contract,
// 0/1/2 exit behavior, location prefix, and invoked-as-script check.
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import ts from 'typescript';

const TEST_NAMES = new Set(['it', 'test']);

export class UsageError extends Error {}

function failUsage(message) {
  throw new UsageError(message);
}

export function parseGuardArgs(argv, defaultRoot) {
  const options = { root: defaultRoot, help: false };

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
export function rootName(expression) {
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

export function isTestCall(node) {
  return ts.isCallExpression(node) && TEST_NAMES.has(rootName(node.expression) ?? '');
}

export function formatLocation(violation, detail) {
  return `${violation.file}:${violation.line}: ${detail}`;
}

export function runGuardMain({
  name,
  usage,
  parseArgs,
  scanRepo,
  formatViolation,
  argv,
}) {
  let options;
  try {
    options = parseArgs(argv);
  } catch (error) {
    if (error instanceof UsageError) {
      console.error(`${name}: ${error.message}`);
      console.error(usage);
      return 2;
    }
    throw error;
  }

  if (options.help) {
    console.log(usage);
    return 0;
  }

  let violations;
  try {
    violations = scanRepo(path.resolve(options.root));
  } catch (error) {
    console.error(`${name}: ${error.message}`);
    return 2;
  }

  if (violations.length === 0) return 0;

  for (const violation of violations) console.error(formatViolation(violation));
  return 1;
}

export function isInvokedAsScript(importMetaUrl, argv1) {
  return (
    argv1 !== undefined &&
    importMetaUrl === pathToFileURL(path.resolve(argv1)).href
  );
}
