// Staging and publish helpers for scripts/screenshots.mjs.
//
// The committed screenshots must never be half-refreshed: one capture, wait, or
// size check can fail after earlier images were written. The script captures
// every page into a throwaway directory under docs/screenshots, validates the
// staged PNGs, then hands the whole set to commitScreenshots(). The commit moves
// the previous files aside and renames every staged file into place
// synchronously, restoring the previous set if any rename fails.
//
// A SIGKILL, OOM kill, or power loss skips cleanup and leaves the staging
// directory behind, so a real run sweeps stages older than the age gate before
// it creates its own. The prefix lives here so the creator and the sweep cannot
// drift apart.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
} from 'node:fs';
import path from 'node:path';

export const SCREENSHOT_STAGE_PREFIX = '.staging-';
export const DEFAULT_SCREENSHOT_STAGE_AGE_MS = 60 * 60_000;

const defaultFs = Object.freeze({
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  renameSync,
  rmSync,
});

function describe(error) {
  return error instanceof Error ? error.message : String(error);
}

function sha256(bytes) {
  return createHash('sha256').update(bytes).digest('hex');
}

export function pngSize(file) {
  const bytes = readFileSync(file);
  assert(bytes.length > 24, `${file} is not a PNG`);
  assert.equal(bytes.subarray(1, 4).toString(), 'PNG', `${file} is not a PNG`);
  return { width: bytes.readUInt32BE(16), height: bytes.readUInt32BE(20) };
}

/**
 * Validate a verification-only capture directory. It must be absolute and
 * outside the repository, so `--output-dir` can never overwrite a committed PNG
 * or leave capture artifacts in the checkout. The path is normalized before the
 * containment check so `docs/screenshots/../..` cannot slip through.
 */
export function resolveCaptureOutputDir({ root, outputDir }) {
  if (typeof root !== 'string' || root === '') {
    throw new TypeError('resolveCaptureOutputDir needs a repository root');
  }
  if (typeof outputDir !== 'string' || outputDir === '') {
    throw new TypeError('resolveCaptureOutputDir needs an outputDir');
  }
  if (!path.isAbsolute(outputDir)) {
    throw new Error('screenshots: --output-dir must be an absolute path');
  }

  const resolvedRoot = path.resolve(root);
  const resolved = path.resolve(outputDir);
  const relative = path.relative(resolvedRoot, resolved);
  const insideRepository =
    relative === '' || (!relative.startsWith('..') && !path.isAbsolute(relative));
  if (insideRepository) {
    throw new Error(
      'screenshots: --output-dir must be outside the repository so it cannot rewrite the committed images',
    );
  }
  return resolved;
}

/** Assert the staged copy of one screenshot has the expected pixel dimensions. */
export function assertPngSize(target, expected) {
  assert.deepEqual(pngSize(target.staged), expected, `${target.label} has the wrong size`);
}

/**
 * Hash every staged capture and compare it with the committed file. A missing
 * committed file is a `new` capture, not an error; any other read failure is a
 * real filesystem problem and propagates.
 */
export function compareScreenshotHashes({ targets, readFile = readFileSync }) {
  return targets.map((target) => {
    const committedFile = target.final ?? target.file;
    const staged = sha256(readFile(target.staged));
    let committed = null;
    try {
      committed = sha256(readFile(committedFile));
    } catch (error) {
      if (error?.code !== 'ENOENT') throw error;
    }
    return {
      name: target.name,
      label: target.label ?? committedFile,
      status: committed === null ? 'new' : committed === staged ? 'unchanged' : 'changed',
      committed,
      staged,
    };
  });
}

/** Print one line per image plus a summary; the default capture keeps publishing. */
export function describeScreenshotHashReport(comparisons) {
  const lines = ['screenshots: capture hash report'];
  for (const comparison of comparisons) {
    lines.push(`  ${comparison.label}: ${comparison.status}`);
  }
  const changed = comparisons.filter((comparison) => comparison.status !== 'unchanged').length;
  if (changed === 0) {
    lines.push(`screenshots: all ${comparisons.length} captures match the committed bytes.`);
    return lines;
  }
  lines.push(
    `screenshots: ${changed} of ${comparisons.length} captures differ from the committed bytes.`,
  );
  lines.push(
    '  A different Chrome build, OS, or host font fallback can change these bytes even with the clock pinned.',
  );
  lines.push(
    '  Run `node scripts/screenshots.mjs --check-unchanged` to verify without writing, or recapture the full set deliberately.',
  );
  return lines;
}

/** Failures for --check-unchanged; every non-unchanged image is a mismatch. */
export function screenshotHashProblems(comparisons) {
  return comparisons
    .filter((comparison) => comparison.status !== 'unchanged')
    .map((comparison) => `${comparison.label}: ${comparison.status}`);
}

/**
 * Create the throwaway capture directory. It lives under docs/screenshots so the
 * later rename stays on one filesystem and cannot fail with EXDEV.
 */
export function createScreenshotStage({ shotsDir, targets, mkdtemp = mkdtempSync }) {
  const dir = mkdtemp(path.join(shotsDir, SCREENSHOT_STAGE_PREFIX));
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
 * Remove capture staging directories left behind by a hard-killed run. Only
 * direct children of `shotsDir` that use the shared stage prefix, are real
 * directories, and are strictly older than the age gate are candidates, so a
 * live run's stage, the committed PNGs, and unrelated hidden files stay put.
 */
export function sweepStaleScreenshotStages({
  shotsDir,
  ageMs = DEFAULT_SCREENSHOT_STAGE_AGE_MS,
  now = Date.now,
  fs = defaultFs,
  log = (message) => console.error(message),
} = {}) {
  if (typeof shotsDir !== 'string' || shotsDir === '') {
    throw new TypeError('sweepStaleScreenshotStages needs a shotsDir');
  }
  if (!Number.isFinite(ageMs) || ageMs < 0) {
    throw new TypeError('sweepStaleScreenshotStages needs a non-negative ageMs');
  }
  if (typeof now !== 'function') {
    throw new TypeError('sweepStaleScreenshotStages needs a now function');
  }

  const removed = [];
  const failed = [];
  const fail = (name, error) => {
    const message = describe(error);
    failed.push({ name, message });
    log(`screenshots: could not sweep stale stage ${name}: ${message}`);
  };

  let entries;
  try {
    entries = fs.readdirSync(shotsDir);
  } catch (error) {
    if (error.code === 'ENOENT') return { removed, failed };
    fail(shotsDir, error);
    return { removed, failed };
  }

  const cutoff = now() - ageMs;
  for (const name of entries) {
    if (!name.startsWith(SCREENSHOT_STAGE_PREFIX)) continue;
    const entry = path.join(shotsDir, name);
    let stats;
    try {
      stats = fs.lstatSync(entry);
    } catch (error) {
      // A vanished entry is already gone; anything else is reported and skipped.
      if (error.code !== 'ENOENT') fail(name, error);
      continue;
    }
    // lstat keeps a matching symlink out of the sweep even when it points at a
    // directory that is old enough to delete.
    if (!stats.isDirectory() || stats.mtimeMs >= cutoff) continue;
    try {
      fs.rmSync(entry, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
      removed.push(entry);
    } catch (error) {
      if (error.code !== 'ENOENT') fail(name, error);
    }
  }

  return { removed, failed };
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
