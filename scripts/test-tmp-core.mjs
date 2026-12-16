import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

function canonicalPath(target) {
  const resolved = path.resolve(target);
  try {
    return realpathSync(resolved);
  } catch {
    return resolved;
  }
}

/** True for `parent` itself and every descendant. */
function isWithin(parent, child) {
  const relative = path.relative(parent, child);
  return (
    relative === '' ||
    (relative !== '..' &&
      !relative.startsWith(`..${path.sep}`) &&
      !path.isAbsolute(relative))
  );
}

function removeTree(target) {
  rmSync(target, { recursive: true, force: true });
}

function fallbackBases(repoRoot) {
  return [...new Set(['/tmp', '/var/tmp', path.dirname(repoRoot)])];
}

function errorReason(error) {
  if (error instanceof Error) return error.message;
  return String(error);
}

function requirePathLabel(prefix) {
  if (
    prefix.length === 0 ||
    prefix === '.' ||
    prefix === '..' ||
    path.isAbsolute(prefix) ||
    prefix.includes('/') ||
    prefix.includes('\\')
  ) {
    throw new Error(`tmpDir prefix must be one path label, got ${JSON.stringify(prefix)}`);
  }
}

/**
 * Create a directory under the first usable base outside the repository. An
 * inherited TMPDIR inside the checkout is never used: fall back to an external
 * writable base, or fail with one actionable error.
 */
export function createOutsideRepoDir({
  tmpdir = os.tmpdir(),
  repoRoot,
  fallbacks = fallbackBases(repoRoot),
  mkdtempPrefix,
  create = (base) => mkdtempSync(path.join(base, mkdtempPrefix)),
  remove = removeTree,
  label = 'test temp dir',
}) {
  const canonicalRepo = canonicalPath(repoRoot);
  const attempts = [];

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
    `Refusing to create ${label} inside repository ${canonicalRepo}: ` +
      `TMPDIR resolves to ${tmpdir}, and no external writable fallback succeeded ` +
      `(${attempts.join('; ')}). Set TMPDIR to a directory outside the checkout or ` +
      `make an external temp base writable.`,
  );
}

/**
 * Create one fresh fixture directory under `root`, rejecting unsafe prefixes
 * and children that resolve to the root, escape it, or land in the repository.
 */
export function createFixtureDir({
  root,
  prefix,
  repoRoot,
  create = (template) => mkdtempSync(template),
  remove = removeTree,
}) {
  requirePathLabel(prefix);
  const dir = create(path.join(root, `${prefix}-`));
  const canonicalRoot = canonicalPath(root);
  const canonicalDir = canonicalPath(dir);
  if (
    canonicalDir === canonicalRoot ||
    !isWithin(canonicalRoot, canonicalDir) ||
    isWithin(canonicalPath(repoRoot), canonicalDir)
  ) {
    remove(dir);
    throw new Error(
      `Refusing to return test fixture directory ${dir}: it must be a child of ` +
        `${root} outside repository ${repoRoot}`,
    );
  }
  return dir;
}
