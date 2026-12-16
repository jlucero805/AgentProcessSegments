import { realpathSync, rmSync, statSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  createFixtureDir,
  createOutsideRepoDir,
} from '../../../scripts/test-tmp-core.mjs';

const REPO_ROOT = realpathSync(
  path.resolve(fileURLToPath(new URL('../../../', import.meta.url))),
);

let root: string | null = null;

interface TmpDirBackstop {
  hadTmpDir: boolean;
  previousTmpDir: string;
}

const backstops: TmpDirBackstop[] = [];

function restoreSavedTmpDir({ hadTmpDir, previousTmpDir }: TmpDirBackstop): void {
  if (hadTmpDir) process.env.TMPDIR = previousTmpDir;
  else delete process.env.TMPDIR;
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

/**
 * Point `TMPDIR` at this test file's root so stray `os.tmpdir()` or `mkdtemp`
 * calls land inside it, and return an idempotent restore for the inherited
 * value (or its absence). Installed by test/setup.ts before test modules load.
 */
export function installTmpDirBackstop(): () => void {
  const hadTmpDir = Object.hasOwn(process.env, 'TMPDIR');
  const previousTmpDir = process.env.TMPDIR ?? '';
  const currentRoot = tmpRoot();
  const entry = { hadTmpDir, previousTmpDir };
  backstops.push(entry);
  process.env.TMPDIR = currentRoot;

  let restored = false;
  return () => {
    if (restored) return;
    restored = true;
    const index = backstops.indexOf(entry);
    if (index !== -1) backstops.splice(index, 1);
    restoreSavedTmpDir(entry);
  };
}

/** This test file's temp root; created on first use and removed after the file. */
export function tmpRoot(): string {
  root ??= createTmpRoot();
  if (backstops.length > 0) process.env.TMPDIR = root;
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

/** The permission bits of `target` (owner, group, and other). */
export function modeOf(target: string): number {
  return statSync(target).mode & 0o777;
}

/** Remove the whole root. Called by test/setup.ts in `afterAll`; safe to repeat. */
export function cleanupTmpDirs(): void {
  if (root === null) return;
  const removed = root;
  rmSync(removed, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
  root = null;
  if (backstops.length > 0 && process.env.TMPDIR === removed) {
    restoreSavedTmpDir(backstops[0]!);
  }
}
