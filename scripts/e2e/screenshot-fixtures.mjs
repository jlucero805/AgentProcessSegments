// Visible fixture paths for scripts/screenshots.mjs.
//
// The Skills and Terminal images render absolute host paths, so this root is a
// literal instead of os.tmpdir(): an inherited TMPDIR must choose only the
// hidden throwaway database/data/config tree, never a committed pixel. Changing
// this value changes those images on purpose.
import path from 'node:path';

export const SCREENSHOT_FIXTURE_ROOT = '/tmp/aps-screenshots-demo';

export const SCREENSHOT_FIXTURE_PATHS = Object.freeze({
  demoRoot: SCREENSHOT_FIXTURE_ROOT,
  pluginsDir: path.join(SCREENSHOT_FIXTURE_ROOT, 'plugins'),
  terminalCwd: path.join(SCREENSHOT_FIXTURE_ROOT, 'repo'),
});
