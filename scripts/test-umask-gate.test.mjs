// Guards the root test gate that re-runs the maintenance permission-repair
// suites under a restrictive umask. CI only runs `npm test`, so the extra pass
// has to be wired there rather than in a workflow step; a fixture that depends
// on permissive creation defaults must fail on every host, not only a hardened
// one.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const repoRoot = path.resolve(fileURLToPath(new URL('..', import.meta.url)));
const pkg = JSON.parse(readFileSync(path.join(repoRoot, 'package.json'), 'utf8'));
const scripts = pkg.scripts ?? {};

const permissionSuites = [
  'test/repair-run-permissions.test.ts',
  'test/repair-upgrade-permissions.test.ts',
  'test/repair-permissions.test.ts',
  'test/permission-repair.test.ts',
];

test('npm test reruns the maintenance permission suites under umask 077', () => {
  const testScript = scripts.test ?? '';
  const umaskScript = scripts['test:permission-umask'] ?? '';

  const serverAt = testScript.indexOf('npm test --workspace src/server');
  const umaskAt = testScript.indexOf('npm run test:permission-umask');
  const webAt = testScript.indexOf('npm test --workspace src/web');
  assert.ok(serverAt >= 0, 'npm test must run the server suite');
  assert.ok(umaskAt > serverAt, 'the umask pass must follow the default-umask server run');
  assert.ok(webAt > umaskAt, 'the umask pass must stay part of the test gate');

  const umaskSetAt = umaskScript.indexOf('umask 077');
  const umaskServerAt = umaskScript.indexOf('npm test --workspace src/server');
  assert.ok(umaskSetAt >= 0, 'test:permission-umask must set umask 077');
  assert.ok(umaskServerAt > umaskSetAt, 'umask 077 must precede the server test command');
  for (const suite of permissionSuites) {
    assert.ok(umaskScript.includes(suite), `test:permission-umask must run ${suite}`);
  }
  assert.doesNotMatch(umaskScript, /\|\| true|; true|continue-on-error/);
  // Keep the gate unconditional: a CI-only branch would let local runs drift.
  assert.doesNotMatch(umaskScript, /\bCI\b/);
});
