// Offline guard for scripts/test-repair-umask.mjs, the optional targeted runner.
// The runner spawns Vitest, so these tests check the wiring and the files it names
// instead of executing the suite a second time.
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const repoRoot = path.resolve(fileURLToPath(new URL('..', import.meta.url)));
const scriptPath = path.join(repoRoot, 'scripts', 'test-repair-umask.mjs');
const script = readFileSync(scriptPath, 'utf8');
const packageJson = JSON.parse(readFileSync(path.join(repoRoot, 'package.json'), 'utf8'));

const FILES = [
  'test/repair-fixtures.test.ts',
  'test/repair-run-permissions.test.ts',
  'test/repair-permissions.test.ts',
  'test/repair-upgrade-permissions.test.ts',
  'test/permission-repair.test.ts',
];

test('npm run test:umask runs the repair suites under umask 0077', () => {
  const command = packageJson.scripts['test'];
  assert.equal(
    command,
    'npm test --workspace src/server && npm run test:server-umask ' +
      '&& npm test --workspace src/web && npm run test:e2e-env',
  );
  assert.equal(packageJson.scripts['test:umask'], 'node scripts/test-repair-umask.mjs');
  assert.equal(
    packageJson.scripts['test:server-umask'],
    "sh -c 'umask 077 && npm test --workspace src/server'",
  );

  assert.equal(
    command.includes('npm run test:umask'),
    false,
    'the root test script must not run the narrow repair umask pass',
  );
  const server = command.indexOf('npm test --workspace src/server');
  const fullUmask = command.indexOf('npm run test:server-umask');
  const web = command.indexOf('npm test --workspace src/web');
  const e2e = command.indexOf('npm run test:e2e-env');
  assert.ok(server > -1 && fullUmask > -1 && web > -1 && e2e > -1);
  assert.ok(
    server < fullUmask && fullUmask < web && web < e2e,
    'the full umask run must sit between the default server and web suites',
  );
});

test('the runner hardens the umask before spawning vitest', () => {
  const umask = script.indexOf('process.umask(UMASK)');
  const spawn = script.indexOf('spawnSync(');
  assert.ok(umask > -1, 'runner must set the umask');
  assert.ok(spawn > -1, 'runner must spawn vitest');
  assert.ok(umask < spawn, 'the umask must be set before the child starts');
  assert.match(script, /const UMASK = 0o077;/);
  assert.ok(
    script.includes('process.exit(child.status ?? 1)'),
    'runner must propagate the Vitest exit status',
  );
});

test('the runner covers every repair permission suite', () => {
  for (const file of FILES) {
    assert.ok(script.includes(file), `runner must run ${file}`);
    assert.ok(existsSync(path.join(repoRoot, 'src/server', file)), `${file} must exist`);
  }
});

test('the runner degrades safely where process.umask is unavailable', () => {
  assert.ok(script.includes("process.platform === 'win32'"), 'runner must skip Windows');
  assert.match(script, /skipped on Windows/);
});
