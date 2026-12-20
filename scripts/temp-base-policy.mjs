import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

function errorReason(error) {
  if (error instanceof Error) return error.message;
  return String(error);
}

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

/** External bases tried after the configured temp dir, in order. */
export function defaultFallbackBases(repoRoot) {
  return [...new Set(['/tmp', '/var/tmp', path.dirname(repoRoot)])];
}

/**
 * Resolve the configured temp dir and fallbacks in order, deduplicated by
 * canonical path. Entries that resolve inside the checkout stay in the list so
 * creation errors can explain why they were skipped; scanners filter them out.
 */
export function resolveTempBases({
  tmpdir = os.tmpdir(),
  repoRoot,
  fallbacks = defaultFallbackBases(repoRoot),
  canonicalize = canonicalPath,
} = {}) {
  const canonicalRepo = canonicalize(repoRoot);
  const seen = new Set();
  const bases = [];

  for (const candidate of [tmpdir, ...fallbacks]) {
    const base = canonicalize(candidate);
    if (seen.has(base)) continue;
    seen.add(base);
    bases.push({
      candidate,
      base,
      insideRepository: isWithin(canonicalRepo, base),
    });
  }

  return { canonicalRepo, bases };
}

/**
 * Create one prefixed directory under the first usable base outside the
 * checkout. Callers keep ownership of cleaning up the returned directory.
 */
export function createExternalTempDir({
  prefix,
  label,
  tmpdir = os.tmpdir(),
  repoRoot,
  fallbacks,
  canonicalize = canonicalPath,
  create = (base) => mkdtempSync(path.join(base, prefix)),
  remove = (dir) => rmSync(dir, { recursive: true, force: true }),
}) {
  const { canonicalRepo, bases } = resolveTempBases({
    tmpdir,
    repoRoot,
    fallbacks,
    canonicalize,
  });
  const attempts = [];

  for (const entry of bases) {
    if (entry.insideRepository) {
      attempts.push(`${entry.candidate} (inside repository)`);
      continue;
    }
    try {
      const created = create(entry.base);
      if (isWithin(canonicalRepo, canonicalize(created))) {
        remove(created);
        attempts.push(`${entry.candidate} (resolved inside repository)`);
        continue;
      }
      return created;
    } catch (error) {
      attempts.push(`${entry.candidate} (${errorReason(error)})`);
    }
  }

  throw new Error(
    `Refusing to create ${label} inside repository ${canonicalRepo}: ` +
      `TMPDIR resolves to ${tmpdir}, and no external writable fallback succeeded ` +
      `(${attempts.join('; ')}). Set TMPDIR to a directory outside the checkout or ` +
      `make an external temp base writable.`,
  );
}
