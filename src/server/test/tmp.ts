import { realpathSync, statSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createTmpDirLifecycle } from '../../../scripts/test-tmp-backstop.mjs';
import {
  createFixtureDir,
  createOutsideRepoDir,
} from '../../../scripts/test-tmp-core.mjs';

const REPO_ROOT = realpathSync(
  path.resolve(fileURLToPath(new URL('../../../', import.meta.url))),
);

export interface CreateTmpRootOptions {
  tmpdir?: string;
  repoRoot?: string;
  fallbacks?: string[];
  create?: (base: string) => string;
  remove?: (dir: string) => void;
}

/**
 * Create this test file's temp root under the first usable base outside the
 * repository. An inherited TMPDIR inside the checkout is never used: fall back
 * to an external writable base, or fail with one actionable error.
 */
export function createTmpRoot({
  tmpdir,
  repoRoot = REPO_ROOT,
  fallbacks,
  create,
  remove,
}: CreateTmpRootOptions = {}): string {
  return createOutsideRepoDir({
    tmpdir,
    repoRoot,
    fallbacks,
    mkdtempPrefix: 'sbox-tests-',
    create,
    remove,
    label: 'server test temp root',
  });
}

const lifecycle = createTmpDirLifecycle({ createRoot: () => createTmpRoot() });

/**
 * Point `TMPDIR` at this test file's root so stray `os.tmpdir()` or `mkdtemp`
 * calls land inside it, and return an idempotent restore for the inherited
 * value (or its absence). Installed by test/setup.ts before test modules load.
 */
export function installTmpDirBackstop(): () => void {
  return lifecycle.installTmpDirBackstop();
}

/** This test file's temp root; created on first use and removed after the file. */
export function tmpRoot(): string {
  return lifecycle.tmpRoot();
}

/** A fresh work directory for one fixture, inside this test file's temp root. */
export function tmpDir(prefix: string): string {
  return createFixtureDir({
    root: tmpRoot(),
    prefix,
    repoRoot: REPO_ROOT,
  });
}

/** The permission bits of `target` (owner, group, and other). */
export function modeOf(target: string): number {
  return statSync(target).mode & 0o777;
}

/** Remove the whole root. Called by test/setup.ts in `afterAll`; safe to repeat. */
export function cleanupTmpDirs(): void {
  lifecycle.cleanupTmpDirs();
}
