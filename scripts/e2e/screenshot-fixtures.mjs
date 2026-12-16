// Visible fixture paths for scripts/screenshots.mjs.
//
// The Skills and Terminal images render absolute host paths, so this root is a
// literal instead of os.tmpdir(): an inherited TMPDIR must choose only the
// hidden throwaway database/data/config tree, never a committed pixel. Changing
// this value changes those images on purpose.
import * as nodeFs from 'node:fs';
import path from 'node:path';

export const SCREENSHOT_FIXTURE_ROOT = '/tmp/aps-screenshots-demo';

// Every capture on a host rewrites the same visible root, so the sibling lock
// keeps two runs from deleting each other's fixtures. Keep it derived from the
// literal so the lock and the root cannot drift apart.
export const SCREENSHOT_FIXTURE_LOCK = `${SCREENSHOT_FIXTURE_ROOT}.lock`;

export const SCREENSHOT_FIXTURE_PATHS = Object.freeze({
  demoRoot: SCREENSHOT_FIXTURE_ROOT,
  pluginsDir: path.join(SCREENSHOT_FIXTURE_ROOT, 'plugins'),
  terminalCwd: path.join(SCREENSHOT_FIXTURE_ROOT, 'repo'),
});

// The marker lives inside the root so removing the root also removes the claim.
// The marker is not visible in any screenshot: only plugins/ and repo/ are read
// by the seeded app. A directory without this exact claim is never recursively
// deleted, even when the capture lock is free.
export const SCREENSHOT_FIXTURE_MARKER_NAME = '.aps-screenshots-fixture';
export const SCREENSHOT_FIXTURE_MARKER = path.join(
  SCREENSHOT_FIXTURE_ROOT,
  SCREENSHOT_FIXTURE_MARKER_NAME,
);
export const SCREENSHOT_FIXTURE_MARKER_TOOL = 'scripts/screenshots.mjs';
export const SCREENSHOT_FIXTURE_MARKER_VERSION = 1;

export function fixtureMarkerPayload() {
  return `${JSON.stringify({
    tool: SCREENSHOT_FIXTURE_MARKER_TOOL,
    version: SCREENSHOT_FIXTURE_MARKER_VERSION,
  })}\n`;
}

const FIXTURE_ROOT_REASONS = Object.freeze({
  'symlink-root': 'the fixture root is a symlink and is never followed or removed',
  'not-directory': 'the fixture root path exists but is not a directory',
  'unreadable-root': 'the fixture root could not be inspected',
  unowned: 'the directory is not empty and has no valid ownership marker',
  'invalid-marker': 'the ownership marker is not a regular valid marker file',
  'symlink-marker': 'the ownership marker is a symlink and is not trusted',
  'unreadable-marker': 'the ownership marker could not be read',
  'claim-failed': 'the fixture root could not be claimed',
});

/**
 * Whether a marker file names this capture tool and marker schema.
 *
 * @param {string | null | undefined} raw
 * @returns {boolean}
 */
export function isValidFixtureMarker(raw) {
  if (typeof raw !== 'string') return false;
  let value;
  try {
    value = JSON.parse(raw);
  } catch {
    return false;
  }
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  return (
    value.tool === SCREENSHOT_FIXTURE_MARKER_TOOL &&
    value.version === SCREENSHOT_FIXTURE_MARKER_VERSION
  );
}

function refused(reason) {
  return { ok: false, state: 'refused', reason };
}

/**
 * Classify the pinned fixture root from a read-only snapshot. Pure: callers
 * supply the observed kinds and entries.
 *
 * @param {{
 *   rootKind?: 'missing' | 'directory' | 'symlink' | 'file' | 'other' | 'unreadable',
 *   entries?: string[],
 *   markerKind?: 'missing' | 'file' | 'symlink' | 'other' | 'unreadable',
 *   markerRaw?: string | null,
 * }} snapshot
 * @returns {{ ok: true, state: 'missing' | 'empty' | 'owned' }
 *   | { ok: false, state: 'refused', reason: string }}
 */
export function classifyFixtureRoot({
  rootKind = 'unreadable',
  entries = [],
  markerKind = 'missing',
  markerRaw = null,
} = {}) {
  if (rootKind === 'missing') return { ok: true, state: 'missing' };
  if (rootKind === 'symlink') return refused('symlink-root');
  if (rootKind === 'file' || rootKind === 'other' || rootKind === 'not-directory') {
    return refused('not-directory');
  }
  if (rootKind !== 'directory') return refused('unreadable-root');

  if (markerKind === 'file' && isValidFixtureMarker(markerRaw)) {
    return { ok: true, state: 'owned' };
  }
  if (markerKind === 'missing') {
    return entries.length === 0 ? { ok: true, state: 'empty' } : refused('unowned');
  }
  if (markerKind === 'symlink') return refused('symlink-marker');
  if (markerKind === 'unreadable') return refused('unreadable-marker');
  return refused('invalid-marker');
}

function probePath(fs, target) {
  try {
    const stats = fs.lstatSync(target);
    if (stats.isSymbolicLink()) return { kind: 'symlink' };
    if (stats.isDirectory()) return { kind: 'directory' };
    if (stats.isFile()) return { kind: 'file' };
    return { kind: 'other' };
  } catch (error) {
    if (error?.code === 'ENOENT') return { kind: 'missing' };
    return { kind: 'unreadable', error: error?.message ?? String(error) };
  }
}

/**
 * Inspect the pinned fixture root without creating, reading through symlinks,
 * or deleting anything. Filesystem access goes through `fs` so tests can cover
 * every branch without touching the real pinned path.
 *
 * @param {{
 *   root?: string,
 *   markerPath?: string,
 *   fs?: typeof nodeFs,
 * }} [options]
 * @returns {ReturnType<typeof classifyFixtureRoot> & { error?: string }}
 */
export function inspectFixtureRoot({
  root = SCREENSHOT_FIXTURE_ROOT,
  markerPath = SCREENSHOT_FIXTURE_MARKER,
  fs = nodeFs,
} = {}) {
  const rootProbe = probePath(fs, root);
  if (rootProbe.kind !== 'directory') {
    const verdict = classifyFixtureRoot({ rootKind: rootProbe.kind });
    return rootProbe.error && !verdict.ok ? { ...verdict, error: rootProbe.error } : verdict;
  }

  let entries;
  try {
    entries = fs.readdirSync(root);
  } catch (error) {
    return {
      ...refused('unreadable-root'),
      error: error?.message ?? String(error),
    };
  }

  const markerProbe = probePath(fs, markerPath);
  if (markerProbe.kind !== 'file') {
    const verdict = classifyFixtureRoot({
      rootKind: 'directory',
      entries,
      markerKind: markerProbe.kind,
    });
    return markerProbe.error && !verdict.ok
      ? { ...verdict, error: markerProbe.error }
      : verdict;
  }

  let markerRaw;
  try {
    markerRaw = fs.readFileSync(markerPath, 'utf8');
  } catch (error) {
    return {
      ...refused('unreadable-marker'),
      error: error?.message ?? String(error),
    };
  }

  return classifyFixtureRoot({
    rootKind: 'directory',
    entries,
    markerKind: 'file',
    markerRaw,
  });
}

/**
 * Claim the fixture root for this capture. Only a missing root, an empty
 * directory, or a valid-marker directory may be claimed. A valid-marker stale
 * root is removed and recreated under the caller's lock; every other existing
 * path is refused without modification.
 *
 * @param {{
 *   root?: string,
 *   markerPath?: string,
 *   fs?: typeof nodeFs,
 * }} [options]
 * @returns {{ ok: true, state: 'missing' | 'empty' | 'owned', root: string, markerPath: string }
 *   | { ok: false, state: 'refused', reason: string, root: string, markerPath: string, error?: string }}
 */
export function claimFixtureRoot({
  root = SCREENSHOT_FIXTURE_ROOT,
  markerPath = SCREENSHOT_FIXTURE_MARKER,
  fs = nodeFs,
} = {}) {
  const verdict = inspectFixtureRoot({ root, markerPath, fs });
  if (!verdict.ok) return { ...verdict, root, markerPath };

  const { state } = verdict;
  let createdRoot = false;
  try {
    if (state === 'missing') {
      fs.mkdirSync(root);
      createdRoot = true;
    } else if (state === 'owned') {
      fs.rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
      fs.mkdirSync(root);
      createdRoot = true;
    }
    fs.writeFileSync(markerPath, fixtureMarkerPayload(), { flag: 'wx', mode: 0o644 });
    return { ok: true, state, root, markerPath };
  } catch (error) {
    if (error?.code !== 'EEXIST') {
      try {
        fs.rmSync(markerPath, { force: true });
      } catch {
        // The marker was never created or is already gone.
      }
    }
    if (createdRoot) {
      try {
        fs.rmdirSync(root);
      } catch {
        // Leave a non-empty root for the next run to refuse; never recurse here.
      }
    }
    return {
      ok: false,
      state: 'refused',
      reason: 'claim-failed',
      root,
      markerPath,
      error: error?.message ?? String(error),
    };
  }
}

/**
 * One-line reason for a refused fixture-root classification.
 *
 * @param {{ reason?: string, error?: string }} verdict
 * @returns {string}
 */
export function describeFixtureRootReason(verdict) {
  const base = FIXTURE_ROOT_REASONS[verdict?.reason] ?? 'the fixture root is not safe to use';
  return verdict?.error ? `${base}: ${verdict.error}` : base;
}

/**
 * Actionable lines printed when the capture refuses to claim the pinned root.
 *
 * @param {{ root?: string, markerPath?: string, reason?: string, error?: string }} result
 * @returns {string[]}
 */
export function formatFixtureRootRefusalLines({
  root = SCREENSHOT_FIXTURE_ROOT,
  markerPath = SCREENSHOT_FIXTURE_MARKER,
  reason,
  error,
} = {}) {
  const changed = reason === 'claim-failed';
  return [
    'screenshots: refusing to use the pinned screenshot fixture root',
    `  root: ${root}`,
    `  marker: ${markerPath}`,
    `  reason: ${describeFixtureRootReason({ reason, error })}`,
    changed
      ? '  the root was not claimed; inspect that path and remove any partial claim before rerunning.'
      : '  the run left this path untouched; inspect it and move or delete it manually before rerunning.',
    '  only a marker-owned directory created by scripts/screenshots.mjs, or an empty directory, may be used.',
  ];
}

// The capture deletes and reseeds the pinned root on the same filesystem that
// holds the sibling lock, the hidden SQLite/WAL tree, and — under the default
// TMPDIR=/tmp — Puppeteer's throwaway browser profile. Node has no portable
// free-space API beyond statfs, and a write probe could not name how much space
// the seed needs; statfs reports both numbers without creating or deleting
// anything. This is a precondition, not a reservation: a host that fills the
// filesystem after the check can still fail with ENOSPC. 256 MiB is a floor
// that catches a nearly-full host (24M free on a 7.9G tmpfs, 2026-12-13)
// without blocking a plausible capture host.
export const SCREENSHOT_FIXTURE_REQUIRED_BYTES = 256 * 1024 * 1024;

function formatSpace(bytes) {
  const mib = bytes / (1024 * 1024);
  const shown = mib < 10 ? Math.round(mib * 10) / 10 : Math.round(mib);
  return `${shown} MiB`;
}

/**
 * Available bytes on the filesystem that would hold the pinned fixture root.
 *
 * A missing root is normal, so this walks up to its nearest existing ancestor;
 * it only walks on ENOENT/ENOTDIR. Any other statfs failure is reported instead
 * of skipped, so an unreadable path can never turn the check into a bypass.
 *
 * @param {string} root
 * @param {(target: string) => { bavail: number, bsize: number }} statfs
 * @returns {{ ok: true, probe: string, availableBytes: number }
 *   | { ok: false, probe: string, error: { code: string | null, message: string } }}
 */
export function readFixtureRootSpace(root = SCREENSHOT_FIXTURE_ROOT, statfs = nodeFs.statfsSync) {
  let probe = path.resolve(root);
  for (;;) {
    try {
      const stats = statfs(probe);
      return { ok: true, probe, availableBytes: stats.bavail * stats.bsize };
    } catch (error) {
      const code = error?.code ?? null;
      const message = error?.message ?? String(error);
      const parent = path.dirname(probe);
      if ((code !== 'ENOENT' && code !== 'ENOTDIR') || parent === probe) {
        return { ok: false, probe, error: { code, message } };
      }
      probe = parent;
    }
  }
}

/**
 * Refusal lines for the pinned fixture root's filesystem, or [] when it can
 * hold the capture. Pure: the caller supplies the statfs result.
 *
 * @param {{
 *   root?: string,
 *   requiredBytes?: number,
 *   space: ReturnType<typeof readFixtureRootSpace>,
 * }} input
 * @returns {string[]}
 */
export function describeFixtureRootSpace({
  root = SCREENSHOT_FIXTURE_ROOT,
  requiredBytes = SCREENSHOT_FIXTURE_REQUIRED_BYTES,
  space,
}) {
  if (space?.ok && space.availableBytes >= requiredBytes) return [];

  if (space?.ok) {
    return [
      'screenshots: not enough space for the pinned screenshot fixture root',
      `  root: ${root}`,
      `  filesystem: ${space.probe}`,
      `  needs: ${formatSpace(requiredBytes)} (${requiredBytes} bytes) free`,
      `  available: ${formatSpace(space.availableBytes)} (${space.availableBytes} bytes)`,
      `  TMPDIR cannot relocate ${root}, so free space on that filesystem and rerun.`,
      '  the capture deletes and reseeds the pinned root itself.',
      '  moving the root would recapture every image under --accept-environment-change.',
    ];
  }

  const code = space?.error?.code ? ` (${space.error.code})` : '';
  return [
    'screenshots: cannot verify free space for the pinned screenshot fixture root',
    `  root: ${root}`,
    `  probe: ${space?.probe ?? root}`,
    `  error${code}: ${space?.error?.message ?? 'statfs returned no usable result'}`,
    '  the capture refuses instead of skipping this check; fix the path and rerun.',
  ];
}
