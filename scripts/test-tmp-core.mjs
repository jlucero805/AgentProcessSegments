import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/** Resolve a path and, when it exists, follow symlinks; fall back to the resolved path. */
export function canonicalPath(target) {
  const resolved = path.resolve(target);
  try {
    return realpathSync(resolved);
  } catch {
    return resolved;
  }
}

/** True for `parent` itself and every descendant. */
export function isWithin(parent, child) {
  const relative = path.relative(parent, child);
  return (
    relative === '' ||
    (relative !== '..' &&
      !relative.startsWith(`..${path.sep}`) &&
      !path.isAbsolute(relative))
  );
}

/** External bases tried in order when a test temp root cannot live in TMPDIR. */
export function defaultFallbackBases(repoRoot) {
  return [...new Set(['/tmp', '/var/tmp', path.dirname(repoRoot)])];
}

function removeTree(target) {
  rmSync(target, { recursive: true, force: true });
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
  fallbacks = defaultFallbackBases(repoRoot),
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

/**
 * Resolve which roots a temp sweep should scan. When the configured temp root
 * is outside the checkout, only that root is scanned. When it resolves inside
 * the checkout, also scan the external fallback bases used by the test temp
 * helpers, deduplicated and with any in-checkout fallback removed.
 */
export function resolveScanRoots({
  root,
  repoRoot,
  fallbacks,
  canonicalize = canonicalPath,
}) {
  const canonicalRepo = canonicalize(repoRoot);
  const canonicalRoot = canonicalize(root);
  if (!isWithin(canonicalRepo, canonicalRoot)) {
    return {
      checkoutLocal: false,
      repoRoot: canonicalRepo,
      root,
      fallbackRoots: [],
      roots: [root],
    };
  }

  const seen = new Set([canonicalRoot]);
  const fallbackRoots = [];
  for (const candidate of fallbacks ?? defaultFallbackBases(canonicalRepo)) {
    const base = canonicalize(candidate);
    if (isWithin(canonicalRepo, base) || seen.has(base)) continue;
    seen.add(base);
    fallbackRoots.push(base);
  }

  return {
    checkoutLocal: true,
    repoRoot: canonicalRepo,
    root,
    fallbackRoots,
    roots: [root, ...fallbackRoots],
  };
}
