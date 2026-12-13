// Remove stale staging directories left by a hard-killed screenshot run.
//
// The capture stages each image in a throwaway `.staging-*` directory under
// docs/screenshots/. Normal cleanup removes that staging directory, but SIGKILL
// or power loss cannot. This helper removes only staging directories for known
// screenshot destinations that are old enough that no live run can own them.
// The staging prefix is imported from screenshot-output.mjs so the stage creator
// and this sweep cannot drift apart.
import * as nodeFs from 'node:fs';
import path from 'node:path';
import { SCREENSHOT_STAGE_PREFIX } from './screenshot-output.mjs';

export const DEFAULT_SCREENSHOT_SIBLING_AGE_MS = 60 * 60_000;

function describe(error) {
  return error instanceof Error ? error.message : String(error);
}

function isStagingDirectory(name) {
  return (
    name.startsWith(SCREENSHOT_STAGE_PREFIX) && name.length > SCREENSHOT_STAGE_PREFIX.length
  );
}

/**
 * Remove stale screenshot staging directories for the supplied destinations.
 *
 * Only `.staging-*` directories whose mtime is at least `olderThanMs` old are
 * removed. A missing directory is ignored, and per-directory cleanup errors are
 * reported through `log` without aborting the sweep. Invalid arguments throw.
 *
 * @param {object} options
 * @param {string[]} options.destinations Committed screenshot paths.
 * @param {number} [options.olderThanMs] Minimum age of a removable artifact.
 * @param {number} [options.now] Clock for the age comparison, in milliseconds.
 * @param {typeof nodeFs} [options.fs] Filesystem seam for tests.
 * @param {(message: string) => void} [options.log] Error sink for cleanup failures.
 * @returns {{ removed: string[], failed: Array<{ file: string, message: string }> }}
 */
export function sweepStaleScreenshotSiblings({
  destinations,
  olderThanMs = DEFAULT_SCREENSHOT_SIBLING_AGE_MS,
  now = Date.now(),
  fs = nodeFs,
  log = () => {},
} = {}) {
  if (!Array.isArray(destinations) || destinations.length === 0) {
    throw new TypeError('sweepStaleScreenshotSiblings needs at least one destination');
  }
  if (!Number.isFinite(olderThanMs) || olderThanMs < 0) {
    throw new TypeError('sweepStaleScreenshotSiblings needs a non-negative olderThanMs');
  }
  if (!Number.isFinite(now)) {
    throw new TypeError('sweepStaleScreenshotSiblings needs a finite now');
  }

  const directories = new Set();
  for (const destination of destinations) {
    if (typeof destination !== 'string' || destination === '') {
      throw new TypeError('sweepStaleScreenshotSiblings destinations must be non-empty strings');
    }
    directories.add(path.dirname(path.resolve(destination)));
  }

  const removed = [];
  const failed = [];
  const fail = (file, error, action) => {
    const message = describe(error);
    failed.push({ file, message });
    log(`failed to ${action} ${file}: ${message}`);
  };

  for (const directory of directories) {
    let entries;
    try {
      entries = fs.readdirSync(directory, { withFileTypes: true });
    } catch (error) {
      if (error?.code !== 'ENOENT') fail(directory, error, 'scan screenshot directory');
      continue;
    }

    for (const entry of entries) {
      if (!entry.isDirectory() || !isStagingDirectory(entry.name)) continue;

      const file = path.join(directory, entry.name);
      let stats;
      try {
        stats = fs.lstatSync(file);
      } catch (error) {
        if (error?.code !== 'ENOENT') {
          fail(file, error, 'inspect stale screenshot staging directory');
        }
        continue;
      }
      if (!stats.isDirectory()) continue;
      if (now - stats.mtimeMs < olderThanMs) continue;

      try {
        fs.rmSync(file, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
        removed.push(file);
      } catch (error) {
        if (error?.code !== 'ENOENT') {
          fail(file, error, 'remove stale screenshot staging directory');
        }
      }
    }
  }

  return { removed, failed };
}
