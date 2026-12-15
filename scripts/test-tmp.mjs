import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO_ROOT = realpathSync(path.resolve(fileURLToPath(new URL('..', import.meta.url))));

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

function errorReason(error) {
  if (error instanceof Error) return error.message;
  return String(error);
}

/**
 * Create one throwaway fixture directory for a script test under the first
 * usable base outside the repository checkout. Callers keep their own cleanup.
 */
export function testTmpDir(prefix) {
  const attempts = [];
  const candidates = [
    ...new Set([os.tmpdir(), '/tmp', '/var/tmp', path.dirname(REPO_ROOT)]),
  ];

  for (const candidate of candidates) {
    const base = canonicalPath(candidate);
    if (isWithin(REPO_ROOT, base)) {
      attempts.push(`${candidate} (inside repository)`);
      continue;
    }
    try {
      const dir = mkdtempSync(path.join(base, prefix));
      if (isWithin(REPO_ROOT, canonicalPath(dir))) {
        rmSync(dir, { recursive: true, force: true });
        attempts.push(`${candidate} (resolved inside repository)`);
        continue;
      }
      return dir;
    } catch (error) {
      attempts.push(`${candidate} (${errorReason(error)})`);
    }
  }

  throw new Error(
    `Refusing to create script test temp dir inside repository ${REPO_ROOT}: ` +
      `TMPDIR resolves to ${os.tmpdir()}, and no external writable fallback succeeded ` +
      `(${attempts.join('; ')}). Set TMPDIR to a directory outside the checkout or ` +
      `make an external temp base writable.`,
  );
}
