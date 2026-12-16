#!/usr/bin/env node
// Reclaim temp dirs left behind by killed or crashed test runs. Normal runs
// delete their own per-file root (src/server/test/setup.ts and
// src/web/src/test/setup.ts); this only looks at direct children of the OS temp
// dir whose names look like mkdtemp output, plus the pinned screenshot fixture
// root, which is matched by exact name because it is a literal, not mkdtemp.
// The pinned root is removed only when it is empty or carries the screenshot
// ownership marker; anything else at that name is reported and left alone.
import { lstatSync, readdirSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  describeFixtureRootReason,
  inspectFixtureRoot,
  SCREENSHOT_FIXTURE_MARKER_NAME,
  SCREENSHOT_FIXTURE_ROOT,
} from './e2e/screenshot-fixtures.mjs';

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
The pinned root is removed only when it is empty or carries its ownership marker;
unowned, malformed, or symlinked roots are reported and left for manual inspection.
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

/**
 * Pick the reclaimable entries in one scanned root. Pure: the caller injects the
 * directory listing, the clock, `lstat`, and the pinned-root inspector, so the
 * age gate, marker rule, and skip reporting are provable without touching the
 * filesystem.
 */
export function selectCandidates({
  root,
  entries,
  cutoff,
  now,
  stat = lstatSync,
  inspect = inspectFixtureRoot,
}) {
  const candidates = [];
  const skipped = [];

  for (const entry of entries) {
    if (!isReclaimableName(entry.name)) continue;
    const pinned = entry.name === PINNED_FIXTURE_NAME;
    if (!pinned && !entry.isDirectory()) continue;
    const dir = path.join(root, entry.name);
    let stats;
    try {
      stats = stat(dir);
    } catch {
      // The directory vanished between readdir and lstat; nothing to do.
      continue;
    }
    if (stats.mtimeMs > cutoff) continue;
    const ageMinutes = Math.floor((now - stats.mtimeMs) / 60_000);

    if (!pinned) {
      candidates.push({ dir, ageMinutes });
      continue;
    }

    const verdict = inspect({
      root: dir,
      markerPath: path.join(dir, SCREENSHOT_FIXTURE_MARKER_NAME),
    });
    if (verdict.ok && (verdict.state === 'owned' || verdict.state === 'empty')) {
      candidates.push({ dir, ageMinutes, pinned: true });
    } else if (verdict.ok && verdict.state === 'missing') {
      // The root vanished after lstat; there is nothing left to reclaim.
    } else {
      skipped.push({ dir, reason: describeFixtureRootReason(verdict) });
    }
  }

  candidates.sort((left, right) => left.dir.localeCompare(right.dir));
  skipped.sort((left, right) => left.dir.localeCompare(right.dir));
  return { candidates, skipped };
}

export function main(
  argv,
  {
    root = os.tmpdir(),
    now = Date.now,
    stat = lstatSync,
    readdir = readdirSync,
    inspect = inspectFixtureRoot,
    remove = (dir) => rmSync(dir, { recursive: true, force: true }),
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
  const { candidates, skipped } = selectCandidates({
    root,
    entries: readdir(root, { withFileTypes: true }),
    cutoff,
    now: at,
    stat,
    inspect,
  });

  if (!apply) {
    out(`would remove ${candidates.length} temp dir(s) older than ${olderThan} min in ${root}`);
    for (const candidate of candidates) out(`  ${candidate.dir} (${candidate.ageMinutes}m)`);
    if (candidates.length === 0) out('nothing to prune');
    for (const entry of skipped) out(`skipped ${entry.dir}: ${entry.reason}`);
    return 0;
  }

  let removed = 0;
  for (const candidate of candidates) {
    if (candidate.pinned) {
      const verdict = inspect({
        root: candidate.dir,
        markerPath: path.join(candidate.dir, SCREENSHOT_FIXTURE_MARKER_NAME),
      });
      if (verdict.ok && verdict.state === 'missing') continue;
      if (!verdict.ok || (verdict.state !== 'owned' && verdict.state !== 'empty')) {
        skipped.push({
          dir: candidate.dir,
          reason: describeFixtureRootReason(verdict),
        });
        continue;
      }
    }
    remove(candidate.dir);
    removed += 1;
  }
  skipped.sort((left, right) => left.dir.localeCompare(right.dir));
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
