import { afterAll } from 'vitest';
import { cleanupTmpDirs, installTmpDirBackstop } from './tmp.js';

// Point TMPDIR at this file's root before test modules load so stray temp calls
// stay inside it. Vitest runs after-hooks in reverse registration order, so a
// test file's own teardown (close the app/db, kill PTYs) runs before this hook.
const restoreTmpDir = installTmpDirBackstop();
afterAll(() => {
  restoreTmpDir();
  cleanupTmpDirs();
});
