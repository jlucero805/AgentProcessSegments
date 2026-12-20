import { mkdtempSync, rmSync } from 'node:fs';
import path from 'node:path';
import {
  canonicalPath,
  createExternalTempDir,
  isWithin,
} from '../../../../scripts/temp-base-policy.mjs';

// Web tests run with cwd at src/web under `npm test --workspace src/web`.
const REPO_ROOT = canonicalPath(path.resolve(process.cwd(), '../..'));

let root: string | null = null;

function removeTree(target: string): void {
  rmSync(target, { recursive: true, force: true });
}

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
export function createTmpRoot(options: CreateTmpRootOptions = {}): string {
  return createExternalTempDir({
    ...options,
    prefix: 'aps-web-tests-',
    label: 'web test temp root',
    repoRoot: options.repoRoot ?? REPO_ROOT,
  });
}

/** This test file's temp root; created on first use and removed after the file. */
export function tmpRoot(): string {
  root ??= createTmpRoot();
  return root;
}

/** A fresh work directory for one fixture, inside this test file's temp root. */
export function tmpDir(prefix: string): string {
  if (
    prefix.length === 0 ||
    prefix === '.' ||
    prefix === '..' ||
    path.isAbsolute(prefix) ||
    prefix.includes('/') ||
    prefix.includes('\\')
  ) {
    throw new Error(
      `tmpDir prefix must be one path label, got ${JSON.stringify(prefix)}`,
    );
  }
  const testRoot = tmpRoot();
  const dir = mkdtempSync(path.join(testRoot, `${prefix}-`));
  const canonicalRoot = canonicalPath(testRoot);
  const canonicalDir = canonicalPath(dir);
  if (
    canonicalDir === canonicalRoot ||
    !isWithin(canonicalRoot, canonicalDir) ||
    isWithin(REPO_ROOT, canonicalDir)
  ) {
    removeTree(dir);
    throw new Error(
      `Refusing to return test fixture directory ${dir}: it must be a child of ` +
        `${testRoot} outside repository ${REPO_ROOT}`,
    );
  }
  return dir;
}

/** Remove the whole root. Called by test/setup.ts in `afterAll`; safe to repeat. */
export function cleanupTmpDirs(): void {
  if (root === null) return;
  rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
  root = null;
}
