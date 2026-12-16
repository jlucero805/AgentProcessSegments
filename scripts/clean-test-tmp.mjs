#!/usr/bin/env node
// Reclaim temp dirs left behind by killed or crashed test runs. Normal runs
// delete their own per-file root (src/server/test/setup.ts and
// src/web/src/test/setup.ts); this only looks at direct children of the OS temp
// dir whose names look like mkdtemp output, plus the pinned screenshot fixture
// root, which is matched by exact name because it is a literal, not mkdtemp.
// When TMPDIR resolves inside the checkout, the test helpers relocate roots to
// external fallback bases, so the sweep also covers those bases.
import { lstatSync, readdirSync, realpathSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { SCREENSHOT_FIXTURE_ROOT } from './e2e/screenshot-fixtures.mjs';

function canonicalPath(target) {
  const resolved = path.resolve(target);
  try {
    return realpathSync(resolved);
  } catch {
    return resolved;
  }
}

const DEFAULT_REPO_ROOT = canonicalPath(
  path.resolve(fileURLToPath(new URL('..', import.meta.url))),
);

/** True for `parent` itself and every descendant. */
function isWithin(parent, child) {
  const relative = path.relative(parent, child);
  return (
    relative === '' ||
    (relative !== '..' &&
      !relative.startsWith(`..${path.sep}`) &&
      !path.isAbsolute(relative))
  );
}

function fallbackBases(repoRoot) {
  return [...new Set(['/tmp', '/var/tmp', path.dirname(repoRoot)])];
}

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

/**
 * Resolve which roots to scan. When the configured temp root is outside the
 * checkout, only that root is scanned (existing behavior). When it resolves
 * inside the checkout, also scan the external fallback bases used by the test
 * temp helpers, deduplicated and with any in-checkout fallback removed.
 */
export function resolveScanRoots({
  root,
  repoRoot = DEFAULT_REPO_ROOT,
  fallbacks,
  canonicalize = canonicalPath,
}) {
  const canonicalRepo = canonicalize(repoRoot);
  const canonicalRoot = canonicalize(root);
  if (!isWithin(canonicalRepo, canonicalRoot)) {
    return {
      checkoutLocal: false,
      repoRoot: canonicalRepo,
      root,
      fallbackRoots: [],
      roots: [root],
    };
  }

  const seen = new Set([canonicalRoot]);
  const fallbackRoots = [];
  for (const candidate of fallbacks ?? fallbackBases(canonicalRepo)) {
    const base = canonicalize(candidate);
    if (isWithin(canonicalRepo, base) || seen.has(base)) continue;
    seen.add(base);
    fallbackRoots.push(base);
  }

  return {
    checkoutLocal: true,
    repoRoot: canonicalRepo,
    root,
    fallbackRoots,
    roots: [root, ...fallbackRoots],
  };
}

export function usage(out = (line) => console.log(line)) {
  out(`Usage: node scripts/clean-test-tmp.mjs [--older-than <minutes>] [--apply]

Lists test temp dirs in ${os.tmpdir()} matching aps-* / sbox-* mkdtemp names,
plus the pinned ${PINNED_FIXTURE_NAME} screenshot fixture root.
When ${os.tmpdir()} resolves inside this checkout, also scans the external
fallback bases used by the test helpers.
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
    repoRoot = DEFAULT_REPO_ROOT,
    fallbacks,
    canonicalize = canonicalPath,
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

  const { apply, olderThan, help } = options;
  if (help) {
    usage(out);
    return 0;
  }

  const scan = resolveScanRoots({ root, repoRoot, fallbacks, canonicalize });
  if (scan.checkoutLocal) {
    const bases = scan.fallbackRoots.length > 0 ? scan.fallbackRoots.join(', ') : '(none)';
    out(
      `note: TMPDIR ${root} is inside checkout ${scan.repoRoot}; ` +
        `also scanning external fallback bases: ${bases}`,
    );
    out(`hint: set TMPDIR to a directory outside ${scan.repoRoot} to keep fixtures in one base`);
  }

  const at = now();
  const cutoff = at - olderThan * 60_000;
  let totalCandidates = 0;

  for (const [index, scanRoot] of scan.roots.entries()) {
    let entries;
    try {
      entries = readdir(scanRoot, { withFileTypes: true });
    } catch (error) {
      if (index === 0) throw error;
      const reason = error instanceof Error ? error.message : String(error);
      err(`clean-test-tmp: skipping unreadable fallback ${scanRoot}: ${reason}`);
      continue;
    }

    const candidates = selectCandidates({
      root: scanRoot,
      entries,
      cutoff,
      now: at,
      stat,
    });
    totalCandidates += candidates.length;

    if (!apply) {
      out(
        `would remove ${candidates.length} temp dir(s) older than ${olderThan} min in ${scanRoot}`,
      );
      for (const candidate of candidates) out(`  ${candidate.dir} (${candidate.ageMinutes}m)`);
      continue;
    }

    let removed = 0;
    for (const candidate of candidates) {
      remove(candidate.dir);
      removed += 1;
    }
    out(`removed ${removed} temp dir(s) older than ${olderThan} min in ${scanRoot}`);
  }

  if (!apply && totalCandidates === 0) out('nothing to prune');
  return 0;
}

const invokedDirectly =
  process.argv[1] !== undefined &&
  pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url;

if (invokedDirectly) {
  process.exitCode = main(process.argv.slice(2));
}
