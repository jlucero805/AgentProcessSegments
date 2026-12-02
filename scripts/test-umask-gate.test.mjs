// Guards the root test gate that re-runs the server suite under a restrictive
// umask. CI only runs `npm test`, so the extra pass has to be wired here rather
// than in a workflow step; a fixture that depends on permissive creation
// defaults must fail on every host, not only on a hardened one.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const repoRoot = path.resolve(fileURLToPath(new URL('..', import.meta.url)));
const pkg = JSON.parse(readFileSync(path.join(repoRoot, 'package.json'), 'utf8'));
const scripts = pkg.scripts ?? {};

test('npm test runs the server suite under the process umask and again under 077', () => {
  const testScript = scripts.test ?? '';
  const umaskScript = scripts['test:server-umask'] ?? '';

  assert.match(testScript, /npm test --workspace src\/server/);
  assert.match(testScript, /npm run test:server-umask/);

  const umaskAt = umaskScript.indexOf('umask 077');
  const serverAt = umaskScript.indexOf('npm test --workspace src/server');
  assert.ok(umaskAt >= 0, 'test:server-umask must set umask 077');
  assert.ok(serverAt > umaskAt, 'umask 077 must precede the server test command');
  assert.doesNotMatch(umaskScript, /\|\| true|; true|continue-on-error/);
  // Keep the gate unconditional: a CI-only branch would let local runs drift.
  assert.doesNotMatch(umaskScript, /\bCI\b/);
});
