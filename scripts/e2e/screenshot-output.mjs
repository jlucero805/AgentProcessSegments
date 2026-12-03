// Staging and publish helpers for scripts/screenshots.mjs.
//
// The committed screenshots must never be half-refreshed: one capture, wait, or
// size check can fail after earlier images were written. The script captures
// every page into a throwaway directory under docs/screenshots, validates the
// staged PNGs, then hands the whole set to commitScreenshots(). The commit moves
// the previous files aside and renames every staged file into place
// synchronously, restoring the previous set if any rename fails.
import assert from 'node:assert/strict';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
} from 'node:fs';
import path from 'node:path';

const defaultFs = Object.freeze({ existsSync, mkdirSync, renameSync, rmSync });

export function pngSize(file) {
  const bytes = readFileSync(file);
  assert(bytes.length > 24, `${file} is not a PNG`);
  assert.equal(bytes.subarray(1, 4).toString(), 'PNG', `${file} is not a PNG`);
  return { width: bytes.readUInt32BE(16), height: bytes.readUInt32BE(20) };
}

/** Assert the staged copy of one screenshot has the expected pixel dimensions. */
export function assertPngSize(target, expected) {
  assert.deepEqual(pngSize(target.staged), expected, `${target.label} has the wrong size`);
}

/**
 * Create the throwaway capture directory. It lives under docs/screenshots so the
 * later rename stays on one filesystem and cannot fail with EXDEV.
 */
export function createScreenshotStage({ shotsDir, targets, mkdtemp = mkdtempSync }) {
  const dir = mkdtemp(path.join(shotsDir, '.staging-'));
  return {
    dir,
    targets: targets.map((target) => {
      const final = target.final ?? target.file;
      return {
        ...target,
        final,
        staged: path.join(dir, path.basename(final)),
      };
    }),
  };
}

/** Remove a staging directory, including any previous/ backup left by a failed commit. */
export function removeScreenshotStage(dir, { remove = rmSync } = {}) {
  remove(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
}

/**
 * Validate every staged image, then publish the complete set. Validation runs
 * before the first committed file moves, so a size failure replaces nothing.
 */
export function commitScreenshots({ stageDir, targets, validate, fs = defaultFs }) {
  if (typeof validate !== 'function') {
    throw new TypeError('commitScreenshots needs a validate function');
  }
  validate(targets);
  publishScreenshots({ stageDir, targets, fs });
}

/**
 * Synchronously move the previous files aside and rename the staged files into
 * place. There is no await in this transaction, so a signal cannot split it. Any
 * thrown error restores the previous set (and removes newly created files that
 * had no previous version) before rethrowing.
 */
export function publishScreenshots({ stageDir, targets, fs = defaultFs }) {
  const previous = path.join(stageDir, 'previous');
  fs.mkdirSync(previous, { recursive: true });
  const published = new Set();

  try {
    for (const target of targets) {
      if (!fs.existsSync(target.final)) continue;
      fs.renameSync(target.final, path.join(previous, target.name));
    }
    for (const target of targets) {
      fs.renameSync(target.staged, target.final);
      published.add(target);
    }
  } catch (error) {
    try {
      for (const target of targets) {
        const backup = path.join(previous, target.name);
        if (fs.existsSync(backup)) {
          fs.renameSync(backup, target.final);
        } else if (published.has(target)) {
          fs.rmSync(target.final, { force: true });
        }
      }
      fs.rmSync(previous, { recursive: true, force: true });
    } catch (rollbackError) {
      // Keep the original failure as the headline; the caller's cleanup still
      // removes the staging directory.
      error.rollbackError = rollbackError;
    }
    throw error;
  }

  fs.rmSync(previous, { recursive: true, force: true });
}
