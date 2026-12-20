import { realpathSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createOutsideRepoDir } from './test-tmp-core.mjs';

const REPO_ROOT = realpathSync(path.resolve(fileURLToPath(new URL('..', import.meta.url))));

/**
 * Create one throwaway fixture directory for a script test under the first
 * usable base outside the repository checkout. Callers keep their own cleanup.
 */
export function testTmpDir(prefix) {
  return createOutsideRepoDir({
    repoRoot: REPO_ROOT,
    mkdtempPrefix: prefix,
    label: 'script test temp dir',
  });
}
