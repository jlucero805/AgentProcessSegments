#!/usr/bin/env node
// Reclaim temp dirs left behind by killed or crashed test runs. Normal runs
// delete their own per-file root (src/server/test/setup.ts and
// src/web/src/test/setup.ts); this only looks at direct children of the OS temp
// dir whose names look like mkdtemp output, plus the pinned screenshot fixture
// root, which is matched by exact name because it is a literal, not mkdtemp.
// The pinned root is reclaimed only while holding the screenshot capture lock,
// so cleanup cannot delete plugins/ or repo/ under a live capture.
import { lstatSync, readdirSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { SCREENSHOT_FIXTURE_LOCK, SCREENSHOT_FIXTURE_ROOT } from './e2e/screenshot-fixtures.mjs';
import {
  acquireScreenshotLock,
  formatLockAge,
  readScreenshotLockStatus,
  releaseScreenshotLock,
} from './e2e/screenshot-lock.mjs';

export const MKDTEMP_NAME = /^(?:aps|sbox)-[a-z0-9][a-z0-9-]*-[A-Za-z0-9]{6}$/;
// scripts/screenshots.mjs pins its visible fixture root to a literal, so the
// mkdtemp pattern can never match it. An exact name is the only extra
// allowance: a suffix rule would widen what --apply can delete.
export const PINNED_FIXTURE_NAME = path.basename(SCREENSHOT_FIXTURE_ROOT);
export const DEFAULT_OLDER_THAN_MINUTES = 60;

export class UsageError extends Error {}

export function isReclaimableName(name) {
  return MKDTEMP_NAME.test(name) || name === PINNED_FIXTURE_NAME;
}

export function usage(out = (line) => console.log(line)) {
  out(`Usage: node scripts/clean-test-tmp.mjs [--older-than <minutes>] [--apply]

Lists test temp dirs in ${os.tmpdir()} matching aps-* / sbox-* mkdtemp names,
plus the pinned ${PINNED_FIXTURE_NAME} screenshot fixture root.
The pinned root is skipped while a screenshot capture holds ${SCREENSHOT_FIXTURE_LOCK};
--apply takes that lock around its final age check and removal.
Dry-run by default; --apply removes them. --older-than defaults to ${DEFAULT_OLDER_THAN_MINUTES}.`);
}

export function parseArgs(argv) {
  let apply = false;
  let olderThan = DEFAULT_OLDER_THAN_MINUTES;
  let help = false;

  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === '--apply') {
      apply = true;
    } else if (arg === '--help' || arg === '-h') {
      help = true;
    } else if (arg === '--older-than') {
      const raw = argv[index + 1];
      index += 1;
      const value = raw === undefined ? Number.NaN : Number(raw);
      if (!Number.isFinite(value) || value < 0) {
        throw new UsageError('--older-than needs a non-negative number of minutes');
      }
      olderThan = value;
    } else {
      throw new UsageError(`unknown argument: ${arg ?? ''}`);
    }
  }

  return { apply, olderThan, help };
}

function isPinnedFixture(dir) {
  return path.basename(dir) === PINNED_FIXTURE_NAME;
}

function errorMessage(error) {
  return error instanceof Error ? error.message : String(error);
}

function describeLockHolder({ holder, ageMs }) {
  if (holder) {
    return (
      `pid ${holder.pid} on host ${holder.host}, ` +
      `started ${holder.startedAt} (${formatLockAge(ageMs)} ago)`
    );
  }
  return `unknown holder, lock age ${formatLockAge(ageMs)}`;
}

function describeLockedReason(lockPath, status) {
  if (status?.state === 'unknown') {
    const detail = status.error?.message ? `: ${status.error.message}` : '';
    return `cannot read the screenshot capture lock ${lockPath}${detail}`;
  }
  return (
    `screenshot capture holds ${lockPath} (${describeLockHolder(status)}); ` +
    'wait for it to finish'
  );
}

function describeAcquireFailure(result, lockPath) {
  if (result?.reason === 'race') {
    return `another process claimed ${lockPath} while reclaiming; wait for it to finish`;
  }
  if (result?.reason === 'held' || result?.reason === 'unreadable') {
    return (
      `cannot acquire the screenshot capture lock ${lockPath} ` +
      `(${describeLockHolder(result)}); wait for it to finish`
    );
  }
  return `cannot acquire the screenshot capture lock ${lockPath}`;
}

/**
 * Filter pinned-root candidates for a dry run using a read-only lock snapshot.
 * A preview must not recover a stale lock or create one, so only absent/stale
 * locks let a pinned candidate stay under "would remove".
 */
function partitionForDryRun(candidates, { lockPath, now, readLock }) {
  const runnable = [];
  const skipped = [];

  for (const candidate of candidates) {
    if (!isPinnedFixture(candidate.dir)) {
      runnable.push(candidate);
      continue;
    }

    let status;
    try {
      status = readLock({ lockPath, now });
    } catch (error) {
      status = {
        state: 'unknown',
        lockPath,
        error: { message: errorMessage(error) },
      };
    }
    if (status?.state === 'absent' || status?.state === 'stale') {
      runnable.push(candidate);
    } else {
      skipped.push({ dir: candidate.dir, reason: describeLockedReason(lockPath, status) });
    }
  }

  return { runnable, skipped };
}

function reclaimPinnedCandidate(
  candidate,
  { cutoff, lockPath, now, stat, remove, acquireLock, releaseLock, skipped },
) {
  let acquired;
  try {
    acquired = acquireLock({ lockPath, now });
  } catch (error) {
    skipped.push({
      dir: candidate.dir,
      reason:
        `cannot acquire the screenshot capture lock ${lockPath}: ` + errorMessage(error),
    });
    return false;
  }
  if (!acquired?.ok) {
    skipped.push({
      dir: candidate.dir,
      reason: describeAcquireFailure(acquired, lockPath),
    });
    return false;
  }

  try {
    let stats;
    try {
      stats = stat(candidate.dir);
    } catch (error) {
      const reason =
        error?.code === 'ENOENT'
          ? 'the fixture root is no longer present'
          : `cannot re-inspect the fixture root: ${errorMessage(error)}`;
      skipped.push({ dir: candidate.dir, reason });
      return false;
    }
    if (typeof stats.isDirectory === 'function' && !stats.isDirectory()) {
      skipped.push({ dir: candidate.dir, reason: 'the fixture root is no longer a directory' });
      return false;
    }
    if (stats.mtimeMs > cutoff) {
      skipped.push({
        dir: candidate.dir,
        reason: 'the fixture root became newer than the age cutoff',
      });
      return false;
    }

    remove(candidate.dir);
    return true;
  } finally {
    releaseLock(acquired.lock);
  }
}

/**
 * Pick the reclaimable entries in one scanned root. Pure: the caller injects the
 * directory listing, the clock, and `lstat`, so the age gate and the
 * directory-only rule are provable without touching the filesystem.
 */
export function selectCandidates({ root, entries, cutoff, now, stat = lstatSync }) {
  const candidates = [];

  for (const entry of entries) {
    if (!entry.isDirectory() || !isReclaimableName(entry.name)) continue;
    const dir = path.join(root, entry.name);
    try {
      const stats = stat(dir);
      if (stats.mtimeMs <= cutoff) {
        candidates.push({ dir, ageMinutes: Math.floor((now - stats.mtimeMs) / 60_000) });
      }
    } catch {
      // The directory vanished between readdir and lstat; nothing to do.
    }
  }

  candidates.sort((left, right) => left.dir.localeCompare(right.dir));
  return candidates;
}

export function main(
  argv,
  {
    root = os.tmpdir(),
    now = Date.now,
    stat = lstatSync,
    readdir = readdirSync,
    remove = (dir) => rmSync(dir, { recursive: true, force: true }),
    lockPath = SCREENSHOT_FIXTURE_LOCK,
    readLock = readScreenshotLockStatus,
    acquireLock = acquireScreenshotLock,
    releaseLock = releaseScreenshotLock,
    out = (line) => console.log(line),
    err = (line) => console.error(line),
  } = {},
) {
  let options;
  try {
    options = parseArgs(argv);
  } catch (error) {
    if (error instanceof UsageError) {
      err(`clean-test-tmp: ${error.message}`);
      return 2;
    }
    throw error;
  }

  const { apply, olderThan, help } = options;
  if (help) {
    usage(out);
    return 0;
  }

  const at = now();
  const cutoff = at - olderThan * 60_000;
  const candidates = selectCandidates({
    root,
    entries: readdir(root, { withFileTypes: true }),
    cutoff,
    now: at,
    stat,
  });

  if (!apply) {
    const { runnable, skipped } = partitionForDryRun(candidates, { lockPath, now, readLock });
    out(`would remove ${runnable.length} temp dir(s) older than ${olderThan} min in ${root}`);
    for (const candidate of runnable) out(`  ${candidate.dir} (${candidate.ageMinutes}m)`);
    if (runnable.length === 0) out('nothing to prune');
    for (const entry of skipped) out(`skipped ${entry.dir}: ${entry.reason}`);
    return 0;
  }

  let removed = 0;
  const skipped = [];
  for (const candidate of candidates) {
    if (isPinnedFixture(candidate.dir)) {
      if (
        reclaimPinnedCandidate(candidate, {
          cutoff,
          lockPath,
          now,
          stat,
          remove,
          acquireLock,
          releaseLock,
          skipped,
        })
      ) {
        removed += 1;
      }
      continue;
    }
    remove(candidate.dir);
    removed += 1;
  }
  out(`removed ${removed} temp dir(s) older than ${olderThan} min in ${root}`);
  for (const entry of skipped) out(`skipped ${entry.dir}: ${entry.reason}`);
  return 0;
}

const invokedDirectly =
  process.argv[1] !== undefined &&
  pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url;

if (invokedDirectly) {
  process.exitCode = main(process.argv.slice(2));
}
