#!/usr/bin/env node
// Run the maintenance permission-repair suites with a restrictive umask so
// fixtures that rely on the process umask fail under `npm test`, including CI.
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const repoRoot = path.resolve(fileURLToPath(new URL('../', import.meta.url)));
const serverDir = path.join(repoRoot, 'src/server');
const vitest = path.join(repoRoot, 'node_modules/vitest/vitest.mjs');
const files = [
  'test/repair-run-permissions.test.ts',
  'test/repair-upgrade-permissions.test.ts',
  'test/repair-permissions.test.ts',
  'test/permission-repair.test.ts',
];

if (!existsSync(vitest)) {
  console.error(`test-umask: missing ${vitest}; run npm ci first`);
  process.exit(1);
}

const previous = process.umask(0o077);
const result = spawnSync(process.execPath, [vitest, 'run', ...files], {
  cwd: serverDir,
  stdio: 'inherit',
});
process.umask(previous);

if (result.error) {
  console.error(`test-umask: ${result.error.message}`);
  process.exit(1);
}
process.exit(result.status ?? 1);
