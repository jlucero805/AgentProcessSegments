import { mkdtempSync, realpathSync, rmSync, statSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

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

function canonicalPath(target: string): string {
  const resolved = path.resolve(target);
  try {
    return realpathSync(resolved);
  } catch {
    return resolved;
  }
}

/** True for `parent` itself and every descendant. */
function isWithin(parent: string, child: string): boolean {
  const relative = path.relative(parent, child);
  return (
    relative === '' ||
    (relative !== '..' &&
      !relative.startsWith(`..${path.sep}`) &&
      !path.isAbsolute(relative))
  );
}

function isInsideRepo(target: string, repoRoot: string): boolean {
  return isWithin(repoRoot, canonicalPath(target));
}

function removeTree(target: string): void {
  rmSync(target, { recursive: true, force: true });
}

function fallbackBases(repoRoot: string): string[] {
  return [...new Set(['/tmp', '/var/tmp', path.dirname(repoRoot)])];
}

function errorReason(error: unknown): string {
  if (error instanceof Error) return error.message;
  return String(error);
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
  tmpdir = os.tmpdir(),
  repoRoot = REPO_ROOT,
  fallbacks = fallbackBases(repoRoot),
  create = (base) => mkdtempSync(path.join(base, 'sbox-tests-')),
  remove = removeTree,
}: CreateTmpRootOptions = {}): string {
  const canonicalRepo = canonicalPath(repoRoot);
  const attempts: string[] = [];

  for (const candidate of [...new Set([tmpdir, ...fallbacks])]) {
    const base = canonicalPath(candidate);
    if (isWithin(canonicalRepo, base)) {
      attempts.push(`${candidate} (inside repository)`);
      continue;
    }
    try {
      const created = create(base);
      if (isWithin(canonicalRepo, canonicalPath(created))) {
        remove(created);
        attempts.push(`${candidate} (resolved inside repository)`);
        continue;
      }
      return created;
    } catch (error) {
      attempts.push(`${candidate} (${errorReason(error)})`);
    }
  }

  throw new Error(
    `Refusing to create server test temp root inside repository ${canonicalRepo}: ` +
      `TMPDIR resolves to ${tmpdir}, and no external writable fallback succeeded ` +
      `(${attempts.join('; ')}). Set TMPDIR to a directory outside the checkout or ` +
      `make an external temp base writable.`,
  );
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
    isInsideRepo(canonicalDir, REPO_ROOT)
  ) {
    removeTree(dir);
    throw new Error(
      `Refusing to return test fixture directory ${dir}: it must be a child of ` +
        `${testRoot} outside repository ${REPO_ROOT}`,
    );
  }
  return dir;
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
