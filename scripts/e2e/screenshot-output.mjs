// Staging and publish helpers for scripts/screenshots.mjs.
//
// The committed screenshots must never be half-refreshed: one capture, wait, or
// size check can fail after earlier images were written. The script captures
// every page into a throwaway directory under docs/screenshots, validates the
// staged PNGs, then hands the whole set to commitScreenshots(). The commit moves
// the previous files aside and renames every staged file (and an optional staged
// approved-environment record) into place synchronously, restoring the previous
// set if any rename fails.
//
// A SIGKILL, OOM kill, or power loss skips cleanup and leaves the staging
// directory behind, so a real run sweeps stale stages through
// scripts/e2e/screenshot-siblings.mjs before it creates its own. The prefix
// lives here so the stage creator and that sweep cannot drift apart.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
} from 'node:fs';
import path from 'node:path';

export const SCREENSHOT_STAGE_PREFIX = '.staging-';

const defaultFs = Object.freeze({
  existsSync,
  mkdirSync,
  renameSync,
  rmSync,
});

function sha256(bytes) {
  return createHash('sha256').update(bytes).digest('hex');
}

export function pngSize(file) {
  const bytes = readFileSync(file);
  assert(bytes.length > 24, `${file} is not a PNG`);
  assert.equal(bytes.subarray(1, 4).toString(), 'PNG', `${file} is not a PNG`);
  return { width: bytes.readUInt32BE(16), height: bytes.readUInt32BE(20) };
}

function isInsideOrEqual(base, target) {
  const relative = path.relative(base, target);
  return (
    relative === '' ||
    (relative !== '..' &&
      !relative.startsWith(`..${path.sep}`) &&
      !path.isAbsolute(relative))
  );
}

function findExistingAncestor(target) {
  let ancestor = target;
  const suffix = [];
  for (;;) {
    try {
      lstatSync(ancestor);
      return { ancestor, suffix };
    } catch (error) {
      if (error?.code !== 'ENOENT') throw error;
      const parent = path.dirname(ancestor);
      if (parent === ancestor) throw error;
      suffix.unshift(path.basename(ancestor));
      ancestor = parent;
    }
  }
}

function resolveCanonicalPath(target, label) {
  const { ancestor, suffix } = findExistingAncestor(target);
  let canonicalAncestor;
  try {
    canonicalAncestor = realpathSync(ancestor);
  } catch (error) {
    throw new Error(
      `screenshots: ${label} cannot be resolved at ${ancestor}: ${error.message}`,
      { cause: error },
    );
  }
  return path.join(canonicalAncestor, ...suffix);
}

/**
 * Validate a verification-only capture directory. It must be absolute and
 * outside the repository, so `--output-dir` can never overwrite a committed PNG
 * or leave capture artifacts in the checkout. Paths are normalized and resolved
 * to canonical real paths before the containment check, so `..` and symlinks
 * cannot slip through. A missing tail is appended to the deepest existing
 * ancestor; an existing dangling or unresolvable symlink fails closed. The
 * canonical output path is returned so staging and publishing use the checked
 * location instead of traversing a symlink.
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
  if (isInsideOrEqual(resolvedRoot, resolved)) {
    throw new Error(
      'screenshots: --output-dir must be outside the repository so it cannot rewrite the committed images',
    );
  }

  const canonicalRoot = resolveCanonicalPath(resolvedRoot, 'repository root');
  const canonicalOutput = resolveCanonicalPath(resolved, '--output-dir');
  if (isInsideOrEqual(canonicalRoot, canonicalOutput)) {
    throw new Error(
      `screenshots: --output-dir ${resolved} resolves to ${canonicalOutput}, inside the repository; --output-dir must be outside the repository so it cannot rewrite the committed images`,
    );
  }
  return canonicalOutput;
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

function discardStagedRecord(record, fs, { keepBackup = false } = {}) {
  if (!record) return;
  const files = keepBackup ? [record.staged] : [record.staged, record.backup];
  for (const file of files) {
    try {
      fs.rmSync(file, { force: true });
    } catch {
      // Cleanup must not mask the publication failure.
    }
  }
}

/**
 * Validate every staged image, then publish the complete set, optionally with a
 * staged approved-environment record in the same transaction. Validation runs
 * before the first committed file moves, so a size failure replaces nothing.
 */
export function commitScreenshots({
  stageDir,
  targets,
  validate,
  record = null,
  fs = defaultFs,
}) {
  if (typeof validate !== 'function') {
    throw new TypeError('commitScreenshots needs a validate function');
  }
  try {
    validate(targets);
    publishScreenshots({ stageDir, targets, record, fs });
  } catch (error) {
    discardStagedRecord(record, fs, { keepBackup: Boolean(error?.rollbackError) });
    throw error;
  }
}

/**
 * Synchronously move the previous files aside and rename the staged files (and
 * an optional staged record) into place. There is no await in this transaction,
 * so a signal cannot split it. Any thrown error restores the previous set (and
 * removes newly created files that had no previous version) before rethrowing.
 */
export function publishScreenshots({
  stageDir,
  targets,
  record = null,
  fs = defaultFs,
}) {
  const previous = path.join(stageDir, 'previous');
  const published = new Set();
  let recordPublished = false;

  try {
    fs.mkdirSync(previous, { recursive: true });
    for (const target of targets) {
      if (!fs.existsSync(target.final)) continue;
      fs.renameSync(target.final, path.join(previous, target.name));
    }
    for (const target of targets) {
      fs.renameSync(target.staged, target.final);
      published.add(target);
    }
    if (record) {
      fs.renameSync(record.staged, record.file);
      recordPublished = true;
    }
  } catch (error) {
    let rollbackFailed = false;
    try {
      if (recordPublished) {
        if (record.hadPrevious) {
          fs.renameSync(record.backup, record.file);
        } else {
          fs.rmSync(record.file, { force: true });
        }
      }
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
      rollbackFailed = true;
      // Keep the original failure as the headline; the caller's cleanup still
      // removes the staging directory.
      error.rollbackError = rollbackError;
    }
    discardStagedRecord(record, fs, { keepBackup: rollbackFailed && recordPublished });
    throw error;
  }

  if (record) {
    fs.rmSync(record.backup, { force: true });
  }
  fs.rmSync(previous, { recursive: true, force: true });
}
