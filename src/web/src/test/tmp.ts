import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// Web tests run with cwd at src/web under `npm test --workspace src/web`.
const REPO_ROOT = realpathSync(path.resolve(process.cwd(), '../..'));

let root: string | null = null;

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
  create = (base) => mkdtempSync(path.join(base, 'aps-web-tests-')),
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
    `Refusing to create web test temp root inside repository ${canonicalRepo}: ` +
      `TMPDIR resolves to ${tmpdir}, and no external writable fallback succeeded ` +
      `(${attempts.join('; ')}). Set TMPDIR to a directory outside the checkout or ` +
      `make an external temp base writable.`,
  );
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

/** Remove the whole root. Called by test/setup.ts in `afterAll`; safe to repeat. */
export function cleanupTmpDirs(): void {
  if (root === null) return;
  rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
  root = null;
}
