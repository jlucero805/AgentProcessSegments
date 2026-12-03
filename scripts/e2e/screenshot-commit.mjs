// Commit a staged screenshot set without leaving a mixed refresh behind.
//
// The capture writes into the run's temp directory. This helper copies each
// staged file to a hidden sibling inside the destination directory (same
// filesystem, so the final rename is atomic per file), backs up any existing
// destination first, then renames every commit sibling into place. A prepare
// failure removes the siblings and touches no destination. A rename failure
// restores the files already replaced, so the committed set is either wholly
// old or wholly new. The function is synchronous on purpose: signal cleanup
// cannot interleave between renames.
import * as nodeFs from 'node:fs';
import path from 'node:path';

const SUFFIX_PATTERN = /^[A-Za-z0-9._-]+$/;

function validateEntries(entries, suffix, fs) {
  if (!Array.isArray(entries) || entries.length === 0) {
    throw new TypeError('commitScreenshotSet needs at least one staged screenshot');
  }
  if (typeof suffix !== 'string' || !SUFFIX_PATTERN.test(suffix)) {
    throw new TypeError('commitScreenshotSet needs a filesystem-safe suffix');
  }

  const stagedPaths = new Set();
  const destinations = new Set();
  return entries.map((entry) => {
    if (entry === null || typeof entry !== 'object') {
      throw new TypeError('commitScreenshotSet entries must be objects');
    }

    const { staged, destination } = entry;
    if (typeof staged !== 'string' || staged === '') {
      throw new TypeError('commitScreenshotSet entry is missing its staged path');
    }
    if (typeof destination !== 'string' || destination === '') {
      throw new TypeError('commitScreenshotSet entry is missing its destination path');
    }

    const stagedPath = path.resolve(staged);
    const destinationPath = path.resolve(destination);
    if (stagedPath === destinationPath) {
      throw new Error(`staged screenshot is already the destination: ${stagedPath}`);
    }
    if (stagedPaths.has(stagedPath)) {
      throw new Error(`duplicate staged screenshot: ${stagedPath}`);
    }
    if (destinations.has(destinationPath)) {
      throw new Error(`duplicate screenshot destination: ${destinationPath}`);
    }
    stagedPaths.add(stagedPath);
    destinations.add(destinationPath);

    if (!fs.existsSync(stagedPath)) {
      throw new Error(`staged screenshot is missing: ${stagedPath}`);
    }

    const basename = path.basename(destinationPath);
    return {
      staged: stagedPath,
      destination: destinationPath,
      commit: path.join(path.dirname(destinationPath), `.${basename}.${suffix}.tmp`),
      backup: path.join(path.dirname(destinationPath), `.${basename}.${suffix}.bak`),
      hadOriginal: false,
    };
  });
}

function removeSiblings(files, fs) {
  const errors = [];
  for (const file of new Set(files)) {
    try {
      fs.unlinkSync(file);
    } catch (error) {
      if (error?.code !== 'ENOENT') errors.push(error);
    }
  }
  return errors;
}

function throwWithCleanup(error, cleanupErrors, message) {
  if (cleanupErrors.length > 0) {
    throw new AggregateError([error, ...cleanupErrors], message);
  }
  throw error;
}

/**
 * Replace every destination with its staged file, or leave the set untouched.
 *
 * @param {object} options
 * @param {{ staged: string, destination: string }[]} options.entries
 * @param {string} options.suffix Hidden-sibling suffix unique to this run.
 * @param {typeof nodeFs} [options.fs] Filesystem seam for tests.
 */
export function commitScreenshotSet({ entries, suffix, fs = nodeFs }) {
  const preparedEntries = validateEntries(entries, suffix, fs);
  const siblings = [];

  try {
    for (const entry of preparedEntries) {
      fs.mkdirSync(path.dirname(entry.destination), { recursive: true });

      if (fs.existsSync(entry.destination)) {
        fs.copyFileSync(entry.destination, entry.backup);
        siblings.push(entry.backup);
        entry.hadOriginal = true;
      }

      fs.copyFileSync(entry.staged, entry.commit);
      siblings.push(entry.commit);
    }
  } catch (error) {
    const cleanupErrors = removeSiblings(siblings, fs);
    throwWithCleanup(error, cleanupErrors, 'failed to prepare the screenshot commit');
  }

  const renamed = [];
  try {
    for (const entry of preparedEntries) {
      fs.renameSync(entry.commit, entry.destination);
      renamed.push(entry);
    }
  } catch (error) {
    const restoreErrors = [];
    const preservedBackups = new Set();
    for (const entry of renamed.reverse()) {
      try {
        if (entry.hadOriginal) fs.renameSync(entry.backup, entry.destination);
        else fs.unlinkSync(entry.destination);
      } catch (restoreError) {
        restoreErrors.push(restoreError);
        if (entry.hadOriginal) preservedBackups.add(entry.backup);
      }
    }

    const cleanupErrors = removeSiblings(
      siblings.filter((file) => !preservedBackups.has(file)),
      fs,
    );
    throwWithCleanup(
      error,
      [...restoreErrors, ...cleanupErrors],
      'failed to commit the screenshot set and restore the previous images',
    );
  }

  const cleanupErrors = removeSiblings(
    preparedEntries.filter((entry) => entry.hadOriginal).map((entry) => entry.backup),
    fs,
  );
  if (cleanupErrors.length > 0) {
    throw new AggregateError(cleanupErrors, 'screenshots committed but backup cleanup failed');
  }
}
