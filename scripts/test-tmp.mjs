import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { canonicalPath, createExternalTempDir } from './temp-base-policy.mjs';

const REPO_ROOT = canonicalPath(path.resolve(fileURLToPath(new URL('..', import.meta.url))));

/**
 * Create one throwaway fixture directory for a script test under the first
 * usable base outside the repository checkout. Callers keep their own cleanup.
 */
export function testTmpDir(prefix) {
  return createExternalTempDir({
    prefix,
    label: 'script test temp dir',
    repoRoot: REPO_ROOT,
  });
}
