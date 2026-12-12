// Remove stale hidden working artifacts left by a hard-killed screenshot run.
//
// The capture stages each image in a throwaway `.staging-*` directory under
// docs/screenshots/ and the older atomic publisher can leave hidden
// `.<basename>.<suffix>.tmp` / `.bak` commit siblings. Normal cleanup removes
// both, but SIGKILL or power loss cannot. This helper removes only artifacts
// that belong to a known screenshot run and are old enough that no live run can
// own them. The staging prefix is imported from screenshot-output.mjs so the
// stage creator and this sweep cannot drift apart.
import * as nodeFs from 'node:fs';
import path from 'node:path';
import { SCREENSHOT_STAGE_PREFIX } from './screenshot-output.mjs';

export const DEFAULT_SCREENSHOT_SIBLING_AGE_MS = 60 * 60_000;
const SUFFIX_PATTERN = /^[A-Za-z0-9._-]+$/;
const KINDS = new Set(['tmp', 'bak']);

function describe(error) {
  return error instanceof Error ? error.message : String(error);
}

function isCommitSibling(name, basenames) {
  if (!name.startsWith('.')) return false;
  const rest = name.slice(1);
  for (const basename of basenames) {
    const prefix = `${basename}.`;
    if (!rest.startsWith(prefix)) continue;
    const tail = rest.slice(prefix.length);
    const separator = tail.lastIndexOf('.');
    if (separator <= 0) continue;
    const suffix = tail.slice(0, separator);
    const kind = tail.slice(separator + 1);
    if (KINDS.has(kind) && SUFFIX_PATTERN.test(suffix)) return true;
  }
  return false;
}

function isStagingDirectory(name) {
  return (
    name.startsWith(SCREENSHOT_STAGE_PREFIX) && name.length > SCREENSHOT_STAGE_PREFIX.length
  );
}

/**
 * Remove stale hidden working artifacts for the supplied screenshot destinations.
 *
 * Only `.staging-*` directories and `.<basename>.<suffix>.tmp|.bak` regular
 * files whose mtime is at least `olderThanMs` old are removed. A missing
 * directory is ignored, and per-artifact cleanup errors are reported through
 * `log` without aborting the sweep. Invalid arguments throw.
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

  const byDirectory = new Map();
  for (const destination of destinations) {
    if (typeof destination !== 'string' || destination === '') {
      throw new TypeError('sweepStaleScreenshotSiblings destinations must be non-empty strings');
    }
    const resolved = path.resolve(destination);
    const directory = path.dirname(resolved);
    let basenames = byDirectory.get(directory);
    if (basenames === undefined) {
      basenames = new Set();
      byDirectory.set(directory, basenames);
    }
    basenames.add(path.basename(resolved));
  }

  const removed = [];
  const failed = [];
  const fail = (file, error, action) => {
    const message = describe(error);
    failed.push({ file, message });
    log(`failed to ${action} ${file}: ${message}`);
  };

  for (const [directory, basenames] of byDirectory) {
    let entries;
    try {
      entries = fs.readdirSync(directory, { withFileTypes: true });
    } catch (error) {
      if (error?.code !== 'ENOENT') fail(directory, error, 'scan screenshot directory');
      continue;
    }

    for (const entry of entries) {
      const staging = entry.isDirectory() && isStagingDirectory(entry.name);
      const sibling = entry.isFile() && isCommitSibling(entry.name, basenames);
      if (!staging && !sibling) continue;

      const file = path.join(directory, entry.name);
      let stats;
      try {
        stats = fs.lstatSync(file);
      } catch (error) {
        if (error?.code !== 'ENOENT') fail(file, error, 'inspect stale screenshot artifact');
        continue;
      }
      if (now - stats.mtimeMs < olderThanMs) continue;

      if (staging) {
        if (!stats.isDirectory()) continue;
        try {
          fs.rmSync(file, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
          removed.push(file);
        } catch (error) {
          if (error?.code !== 'ENOENT') {
            fail(file, error, 'remove stale screenshot staging directory');
          }
        }
      } else {
        if (!stats.isFile()) continue;
        try {
          fs.unlinkSync(file);
          removed.push(file);
        } catch (error) {
          if (error?.code !== 'ENOENT') fail(file, error, 'remove stale screenshot sibling');
        }
      }
    }
  }

  return { removed, failed };
}
