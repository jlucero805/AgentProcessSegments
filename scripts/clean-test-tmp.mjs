#!/usr/bin/env node
// Reclaim temp dirs left behind by killed or crashed test runs. Normal runs
// delete their own per-file root (src/server/test/setup.ts and
// src/web/src/test/setup.ts); this only looks at direct children of the
// default scan roots (the OS temp dir and the pinned fixture root's parent,
// deduped) whose names look like mkdtemp output, plus the pinned screenshot
// fixture root, which is matched by exact name because it is a literal, not
// mkdtemp.
import { lstatSync, readdirSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { SCREENSHOT_FIXTURE_ROOT } from './e2e/screenshot-fixtures.mjs';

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
  out(`Usage: node scripts/clean-test-tmp.mjs [--older-than <minutes>] [--apply] [--root <dir>]...

Lists test temp dirs in ${os.tmpdir()} and the pinned fixture parent ${path.dirname(SCREENSHOT_FIXTURE_ROOT)}
(deduped when they match) matching aps-* / sbox-* mkdtemp names, plus the pinned
${PINNED_FIXTURE_NAME} screenshot fixture root. Repeated --root <dir> options replace that default scan set.
Dry-run by default; --apply removes them. --older-than defaults to ${DEFAULT_OLDER_THAN_MINUTES}.`);
}

/**
 * Pick the ordered, deduped scan roots. Pure: explicit `--root` values replace
 * the default pair of the OS temp dir and the pinned fixture root's parent, and
 * normalized duplicates collapse without touching the filesystem.
 */
export function resolveScanRoots({
  tmpdir = os.tmpdir(),
  pinnedRoot = SCREENSHOT_FIXTURE_ROOT,
  roots = [],
} = {}) {
  const selected = roots.length > 0 ? roots : [tmpdir, path.dirname(pinnedRoot)];
  return [...new Set(selected.map((root) => path.resolve(root)))];
}

export function parseArgs(argv) {
  let apply = false;
  let olderThan = DEFAULT_OLDER_THAN_MINUTES;
  let help = false;
  const roots = [];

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
    } else if (arg === '--root') {
      const raw = argv[index + 1];
      index += 1;
      if (raw === undefined || raw.trim() === '' || raw.startsWith('-')) {
        throw new UsageError('--root needs a directory');
      }
      roots.push(raw);
    } else {
      throw new UsageError(`unknown argument: ${arg ?? ''}`);
    }
  }

  return { apply, olderThan, help, roots };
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
    root,
    tmpdir = os.tmpdir(),
    pinnedRoot = SCREENSHOT_FIXTURE_ROOT,
    now = Date.now,
    stat = lstatSync,
    readdir = readdirSync,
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

  const { apply, olderThan, help, roots: explicitRoots } = options;
  if (help) {
    usage(out);
    return 0;
  }

  const roots = resolveScanRoots({
    tmpdir,
    pinnedRoot,
    roots: explicitRoots.length > 0 ? explicitRoots : root === undefined ? [] : [root],
  });
  const rootLabel = roots.join(', ');
  const at = now();
  const cutoff = at - olderThan * 60_000;
  const candidates = roots
    .flatMap((scanRoot) =>
      selectCandidates({
        root: scanRoot,
        entries: readdir(scanRoot, { withFileTypes: true }),
        cutoff,
        now: at,
        stat,
      }),
    )
    .sort((left, right) => left.dir.localeCompare(right.dir));

  if (!apply) {
    out(`would remove ${candidates.length} temp dir(s) older than ${olderThan} min in ${rootLabel}`);
    for (const candidate of candidates) out(`  ${candidate.dir} (${candidate.ageMinutes}m)`);
    if (candidates.length === 0) out('nothing to prune');
    return 0;
  }

  let removed = 0;
  for (const candidate of candidates) {
    remove(candidate.dir);
    removed += 1;
  }
  out(`removed ${removed} temp dir(s) older than ${olderThan} min in ${rootLabel}`);
  return 0;
}

const invokedDirectly =
  process.argv[1] !== undefined &&
  pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url;

if (invokedDirectly) {
  process.exitCode = main(process.argv.slice(2));
}
