// Visible fixture paths for scripts/screenshots.mjs.
//
// The Skills and Terminal images render absolute host paths, so this root is a
// literal instead of os.tmpdir(): an inherited TMPDIR must choose only the
// hidden throwaway database/data/config/log/XDG tree, never a committed pixel.
// Changing this value changes those images on purpose.
import { statfsSync } from 'node:fs';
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
export function readFixtureRootSpace(root = SCREENSHOT_FIXTURE_ROOT, statfs = statfsSync) {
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
