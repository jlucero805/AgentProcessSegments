import { realpathSync, rmSync } from 'node:fs';
import path from 'node:path';
import {
  createFixtureDir,
  createOutsideRepoDir,
} from '../../../../scripts/test-tmp-core.mjs';

// Web tests run with cwd at src/web under `npm test --workspace src/web`.
const REPO_ROOT = realpathSync(path.resolve(process.cwd(), '../..'));

let root: string | null = null;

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
    mkdtempPrefix: 'aps-web-tests-',
    create,
    remove,
    label: 'web test temp root',
  });
}

/** This test file's temp root; created on first use and removed after the file. */
export function tmpRoot(): string {
  root ??= createTmpRoot();
  return root;
}

/** A fresh work directory for one fixture, inside this test file's temp root. */
export function tmpDir(prefix: string): string {
  return createFixtureDir({
    root: tmpRoot(),
    prefix,
    repoRoot: REPO_ROOT,
  });
}

/** Remove the whole root. Called by test/setup.ts in `afterAll`; safe to repeat. */
export function cleanupTmpDirs(): void {
  if (root === null) return;
  rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
  root = null;
}
