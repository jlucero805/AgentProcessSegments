#!/usr/bin/env node
// Run the repair/permission suites with a hardened umask. Fixtures that rely on
// mkdirSync defaults pass under the usual 022 and fail on a host that runs
// umask 0077, so `npm run test:umask` re-runs them at 0077 instead of trusting
// the caller's umask. The root `npm test` chain covers these suites through the
// full-suite `test:server-umask` pass; this runner is the optional targeted
// command. `process.umask` is POSIX-only; the mode assertions those suites make
// are skipped on Windows, so this runner skips there too.
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const repoRoot = fileURLToPath(new URL('..', import.meta.url));
const serverDir = path.join(repoRoot, 'src/server');
const UMASK = 0o077;
const FILES = [
  'test/repair-fixtures.test.ts',
  'test/repair-run-permissions.test.ts',
  'test/repair-permissions.test.ts',
  'test/repair-upgrade-permissions.test.ts',
  'test/permission-repair.test.ts',
];

function fail(message) {
  console.error(`test-repair-umask: ${message}`);
  process.exit(2);
}

if (process.platform === 'win32') {
  console.log('test-repair-umask: skipped on Windows (POSIX mode assertions)');
  process.exit(0);
}

const serverRequire = createRequire(path.join(serverDir, 'package.json'));

let vitestBin;
try {
  vitestBin = path.join(
    path.dirname(serverRequire.resolve('vitest/package.json')),
    'vitest.mjs',
  );
} catch {
  fail('vitest is not installed; run npm ci');
}
if (!existsSync(vitestBin)) fail(`vitest not found at ${vitestBin}; run npm ci`);

console.log(`test-repair-umask: vitest run under umask 0${UMASK.toString(8)}`);
const previous = process.umask(UMASK);
const child = spawnSync(process.execPath, [vitestBin, 'run', ...FILES], {
  cwd: serverDir,
  env: process.env,
  stdio: 'inherit',
});
process.umask(previous);
process.exit(child.status ?? 1);
