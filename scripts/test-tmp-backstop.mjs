import { rmSync } from 'node:fs';

function removeTree(target) {
  rmSync(target, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
}

function restoreSavedTmpDir({ hadTmpDir, previousTmpDir }) {
  if (hadTmpDir) process.env.TMPDIR = previousTmpDir;
  else delete process.env.TMPDIR;
}

/**
 * Per-file temp-root lifecycle for one test file: cached root creation, cleanup,
 * and a TMPDIR backstop that points at the current root while active.
 */
export function createTmpDirLifecycle({ createRoot, remove = removeTree }) {
  let root = null;
  const backstops = [];

  /**
   * Point `TMPDIR` at this test file's root so stray `os.tmpdir()` or `mkdtemp`
   * calls land inside it, and return an idempotent restore for the inherited
   * value (or its absence). Installed by test/setup.ts before test modules load.
   */
  function installTmpDirBackstop() {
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
  function tmpRoot() {
    root ??= createRoot();
    if (backstops.length > 0) process.env.TMPDIR = root;
    return root;
  }

  /** Remove the whole root. Called by test/setup.ts in `afterAll`; safe to repeat. */
  function cleanupTmpDirs() {
    if (root === null) return;
    const removed = root;
    remove(removed);
    root = null;
    if (backstops.length > 0 && process.env.TMPDIR === removed) {
      restoreSavedTmpDir(backstops[0]);
    }
  }

  return { tmpRoot, cleanupTmpDirs, installTmpDirBackstop };
}
