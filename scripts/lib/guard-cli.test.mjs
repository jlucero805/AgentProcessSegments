// Offline tests for scripts/lib/guard-cli.mjs, the shared CLI contract used by
// the static web guards.
import assert from 'node:assert/strict';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { test } from 'node:test';
import ts from 'typescript';
import {
  formatLocation,
  isInvokedAsScript,
  isTestCall,
  parseGuardArgs,
  rootName,
  runGuardMain,
  UsageError,
} from './guard-cli.mjs';

const NAME = 'check-example';
const USAGE = [
  'Usage: node scripts/check-example.mjs [--root <dir>] [--help]',
  '',
  'Exit codes: 0 = clean; 1 = violations; 2 = usage or I/O error.',
].join('\n');

function assertUsageError(argv, message) {
  assert.throws(
    () => parseGuardArgs(argv, '/repo'),
    (error) => error instanceof UsageError && error.message === message,
    `expected UsageError: ${message}`,
  );
}

function captureOutput(run) {
  const stdout = [];
  const stderr = [];
  const originalLog = console.log;
  const originalError = console.error;
  console.log = (...args) => {
    stdout.push(args.join(' '));
  };
  console.error = (...args) => {
    stderr.push(args.join(' '));
  };
  try {
    const code = run();
    return {
      code,
      stdout: stdout.length === 0 ? '' : `${stdout.join('\n')}\n`,
      stderr: stderr.length === 0 ? '' : `${stderr.join('\n')}\n`,
    };
  } finally {
    console.log = originalLog;
    console.error = originalError;
  }
}

function runExample(overrides = {}) {
  return runGuardMain({
    name: NAME,
    usage: USAGE,
    parseArgs: () => ({ root: '/repo', help: false }),
    scanRepo: () => [],
    formatViolation: (violation) => violation.message,
    argv: [],
    ...overrides,
  });
}

function expressionOf(source) {
  const sourceFile = ts.createSourceFile(
    'fixture.ts',
    source,
    ts.ScriptTarget.Latest,
    true,
    ts.ScriptKind.TS,
  );
  return sourceFile.statements[0].expression;
}

test('parseGuardArgs parses --root and help with the supplied default root', () => {
  assert.deepEqual(parseGuardArgs([], '/repo'), { root: '/repo', help: false });
  assert.deepEqual(parseGuardArgs(['--root', '/tmp/example'], '/repo'), {
    root: '/tmp/example',
    help: false,
  });
  assert.deepEqual(parseGuardArgs(['--root=/tmp/example'], '/repo'), {
    root: '/tmp/example',
    help: false,
  });
  assert.deepEqual(parseGuardArgs(['--help'], '/repo'), {
    root: '/repo',
    help: true,
  });
  assert.deepEqual(parseGuardArgs(['-h'], '/repo'), {
    root: '/repo',
    help: true,
  });
  assert.deepEqual(parseGuardArgs(['--root=/tmp/example', '-h'], '/repo'), {
    root: '/tmp/example',
    help: true,
  });
});

test('parseGuardArgs rejects invalid arguments with UsageError', () => {
  assertUsageError(['--root'], '--root needs a directory');
  assertUsageError(['--root', ''], '--root needs a directory');
  assertUsageError(['--root='], '--root needs a directory');
  assertUsageError(['--nope'], 'unknown option: --nope');
  assertUsageError(['-x'], 'unknown option: -x');
  assertUsageError(['extra'], 'unexpected argument: extra');
});

test('rootName returns the leftmost identifier of a call chain', () => {
  assert.equal(rootName(expressionOf("it('plain', () => {});")), 'it');
  assert.equal(rootName(expressionOf("it.each([1])('case', () => {});")), 'it');
  assert.equal(rootName(expressionOf("test.concurrent('x', () => {});")), 'test');
  assert.equal(rootName(expressionOf("screen.findByRole('button');")), 'screen');
  assert.equal(rootName(expressionOf("'literal';")), null);
});

test('isTestCall recognizes plain and chained it/test registrations', () => {
  for (const source of [
    "it('plain', () => {});",
    "it.each([1])('case', () => {});",
    "test.concurrent('parallel', () => {});",
  ]) {
    assert.equal(isTestCall(expressionOf(source)), true, source);
  }
  for (const source of [
    "describe('suite', () => {});",
    "waitFor(() => {});",
    "vi.it('aliased', () => {});",
  ]) {
    assert.equal(isTestCall(expressionOf(source)), false, source);
  }
});

test('formatLocation prefixes file and line to rule-specific detail', () => {
  assert.equal(
    formatLocation({ file: 'src/web/src/A.test.tsx', line: 12, call: 'waitFor' }, 'detail'),
    'src/web/src/A.test.tsx:12: detail',
  );
});

test('isInvokedAsScript compares argv[1] with the module URL', () => {
  const scriptPath = path.resolve('/repo/scripts/check-example.mjs');
  const moduleUrl = pathToFileURL(scriptPath).href;
  assert.equal(isInvokedAsScript(moduleUrl, scriptPath), true);
  assert.equal(isInvokedAsScript(moduleUrl, path.relative(process.cwd(), scriptPath)), true);
  assert.equal(isInvokedAsScript(moduleUrl, '/repo/scripts/other.mjs'), false);
  assert.equal(isInvokedAsScript(moduleUrl, undefined), false);
});

test('runGuardMain runs a clean scan and passes the resolved root', () => {
  let seenRoot;
  const result = captureOutput(() =>
    runExample({
      parseArgs: () => ({ root: '.', help: false }),
      scanRepo: (root) => {
        seenRoot = root;
        return [];
      },
    }),
  );

  assert.equal(seenRoot, path.resolve('.'));
  assert.deepEqual(result, { code: 0, stdout: '', stderr: '' });
});

test('runGuardMain prints usage for help without scanning', () => {
  let seenArgv;
  let scanned = false;
  const result = captureOutput(() =>
    runExample({
      argv: ['--help'],
      parseArgs: (argv) => {
        seenArgv = argv;
        return { root: '/repo', help: true };
      },
      scanRepo: () => {
        scanned = true;
        return [];
      },
    }),
  );

  assert.deepEqual(seenArgv, ['--help']);
  assert.equal(scanned, false);
  assert.deepEqual(result, { code: 0, stdout: `${USAGE}\n`, stderr: '' });
});

test('runGuardMain returns 2 with usage for UsageError', () => {
  let scanned = false;
  const result = captureOutput(() =>
    runExample({
      parseArgs: () => {
        throw new UsageError('unknown option: --nope');
      },
      scanRepo: () => {
        scanned = true;
        return [];
      },
    }),
  );

  assert.equal(scanned, false);
  assert.deepEqual(result, {
    code: 2,
    stdout: '',
    stderr: `${NAME}: unknown option: --nope\n${USAGE}\n`,
  });
});

test('runGuardMain rethrows non-UsageError parse failures', () => {
  const failure = new Error('boom');
  assert.throws(
    () =>
      runExample({
        parseArgs: () => {
          throw failure;
        },
      }),
    (error) => error === failure,
  );
});

test('runGuardMain returns 2 without usage when the scan throws', () => {
  const result = captureOutput(() =>
    runExample({
      scanRepo: () => {
        throw new Error('ENOENT: missing root');
      },
    }),
  );

  assert.deepEqual(result, {
    code: 2,
    stdout: '',
    stderr: `${NAME}: ENOENT: missing root\n`,
  });
});

test('runGuardMain prints formatted violations in order and returns 1', () => {
  const seen = [];
  const result = captureOutput(() =>
    runExample({
      scanRepo: (root) => {
        seen.push(root);
        return [{ message: 'first' }, { message: 'second' }];
      },
      formatViolation: (violation) => {
        seen.push(`format:${violation.message}`);
        return `formatted ${violation.message}`;
      },
    }),
  );

  assert.deepEqual(seen, [path.resolve('/repo'), 'format:first', 'format:second']);
  assert.deepEqual(result, {
    code: 1,
    stdout: '',
    stderr: 'formatted first\nformatted second\n',
  });
});
